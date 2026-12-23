import type { SseEventType } from '@saas/shared';
import { useAuthStore } from '@/stores/auth';
import { useTenantStore } from '@/stores/tenant';
import { refreshAccessToken } from './client';
import { queryClient } from './queryClient';

/**
 * SSE 长连接消费封装（19 方案 v1.1 §3）。
 *
 * 为什么是 fetch 而不是 EventSource：本项目 JWT 走 Authorization header
 * （ai.controller.ts 注释同款结论），原生 EventSource 带不了自定义头，不可用。
 * fetch 可带 Authorization + X-Tenant-Id；帧解析复用 sse.ts consumeSse 的半帧
 * 缓冲思路——但**不复用原函数**：它 done 即 resolve，长连接要的是「持续消费
 * 不随 done 结束」，这里泛化成内置重连的完整循环。
 *
 * 可靠性三件套（AC-06/07）：
 * - 断线自动重连：指数退避 1s→2s→4s… 封顶 30s；
 * - 连续失败 ≥3 次降级：30s 轮询 notifications.unreadCount（invalidate 复用
 *   NotificationBell 的既有 query，不另起一套请求）；
 * - 恢复自动升级回 SSE：degraded 态下每 30s 探测一次建连，成功即回 connected。
 */
export type EventConnectionState = 'connected' | 'reconnecting' | 'degraded';

/** 事件回调注册表：只注册关心的类型；payload 由调用方按 shared schema 收窄 */
type EventHandlers = Partial<Record<SseEventType, (payload: unknown) => void>>;

/** 退避基数 1s，逐次翻倍，30s 封顶（AC-06） */
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** 连续失败次数达到该值即降级轮询（AC-07） */
const DEGRADED_THRESHOLD = 3;
/** 降级轮询周期，与 NotificationBell 既有 refetchInterval 同节奏 */
const DEGRADED_POLL_MS = 30_000;

/** 逐行解析一帧；与 sse.ts parseFrame 同语义（无 data 行的帧返回 null） */
function parseFrame(raw: string): { event: string; data: string } | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

/**
 * 建立 SSE 长连接并分发事件。返回 cleanup 函数：组件卸载 / 租户切换时调用，
 * abort 在途 fetch 并停掉全部定时器。token 与租户每轮建连实时读 store——
 * refresh / 切租户后下一轮自动带上新值，不缓存凭据。
 */
export function connectEvents(
  handlers: EventHandlers,
  onState?: (s: EventConnectionState) => void,
): () => void {
  const controller = new AbortController();
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let degradedTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let backoffMs = BACKOFF_BASE_MS;

  const dispatch = (frame: { event: string; data: string }): void => {
    const handler = handlers[frame.event as SseEventType];
    if (!handler) return; // heartbeat 等未注册事件直接忽略
    try {
      handler(JSON.parse(frame.data) as unknown);
    } catch {
      // 单帧 JSON 损坏理论不可达：丢弃该帧，不让它拖垮整条连接
    }
  };

  /** 单次建连 + 持续消费。返回 true = 曾成功建立（之后流结束属断线重连路径） */
  const consumeOnce = async (): Promise<boolean> => {
    const token = useAuthStore.getState().accessToken;
    const tenantId = useTenantStore.getState().currentTenantId;
    // 未登录 / 未选租户（还没进工作台）：按一次失败计，登录就绪后下一轮自然成功
    if (!token || !tenantId) return false;
    const res = await fetch(`${import.meta.env.VITE_API_BASE_URL}/events/stream`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Tenant-Id': tenantId,
      },
      signal: controller.signal,
    });

    // 401 与 client.ts 拦截器同源语义：先试一次 refresh，换到的新 token 由下一轮带上
    if (res.status === 401) {
      await refreshAccessToken().catch(() => undefined);
      return false;
    }
    if (!res.ok || !res.body) return false;
    onState?.('connected');
    failures = 0;
    backoffMs = BACKOFF_BASE_MS;
    stopDegradedPolling();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      // done / 网络断 / 服务端重启：外层按「本次连接结束」进入重连节奏
      if (done) return true;
      // stream: true 保留多字节字符跨 chunk 的半截状态（sse.ts 同款理由）
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = parseFrame(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
        if (frame) dispatch(frame);
      }
    }
  };
  const startDegradedPolling = (): void => {
    if (degradedTimer) return;
    onState?.('degraded');
    // 只 invalidate 既有 queryKey：真正的请求逻辑与 401 处理都在 NotificationBell
    // 的 useQuery 里，这里不重复实现（AC-07 的「复用轮询」）
    degradedTimer = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: ['notification-unread'] });
    }, DEGRADED_POLL_MS);
  };

  const stopDegradedPolling = (): void => {
    if (!degradedTimer) return;
    clearInterval(degradedTimer);
    degradedTimer = null;
  };

  const scheduleReconnect = (): void => {
    if (stopped) return;
    failures += 1;
    // degraded 态下探测间隔固定 30s（不再是短退避）：SSE 大概率持续不可用，
    // 高频探测只会白烧连接；探测成功即升级回 SSE
    const delay = failures >= DEGRADED_THRESHOLD ? DEGRADED_POLL_MS : backoffMs;
    if (failures < DEGRADED_THRESHOLD) onState?.('reconnecting');
    reconnectTimer = setTimeout(() => {
      consumeOnce()
        .catch(() => false)
        .then((ok) => {
          if (stopped) return;
          if (!ok) {
            backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
          }
        });
    }, delay);
  };

  const connect = (): void => {
    consumeOnce()
      .catch(() => false as const)
      .then((ok) => {
        if (stopped) return;
        // ok=true：曾连接后流结束（服务端断开/网络断），failures 已在 connected
        // 时清零——从 1s 退避重新起跳；ok=false 直接按失败计数走
        scheduleReconnect();
      });
  };

  const cleanup = (): void => {
    stopped = true;
    controller.abort();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    stopDegradedPolling();
  };

  connect();
  return cleanup;
}
