import type {
  AiConversationListResult,
  AiDocument,
  AiDocumentBindInput,
  AiDocumentListResult,
  AiDocumentQuery,
  AiAskInput,
  AiMessageListResult,
  AiStreamEvent,
  AiUsage,
} from '@saas/shared';
import { api, type ApiError } from './client';
import { consumeSse } from './sse';

/**
 * AI 域请求（14 方案 §5）。普通 CRUD 走统一实例（api，信封自动解包）；
 * /ai/ask 例外——响应是事件流不是 JSON 信封，用裸 fetch（D-03），
 * 鉴权头 / 租户头与 client.ts 拦截器同源手注入。
 */
const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';

export const aiApi = {
  // query 走 params 序列化：keyword 可选（undefined 不上 URL），limit/offset 有默认
  listDocuments: (query: AiDocumentQuery) =>
    api.get<AiDocumentListResult>('/ai/documents', { params: query }),
  bindDocument: (data: AiDocumentBindInput) => api.post<AiDocument>('/ai/documents', data),
  removeDocument: (id: string) => api.delete<void>(`/ai/documents/${id}`),
  getUsage: () => api.get<AiUsage>('/ai/usage'),
  listConversations: () => api.get<AiConversationListResult>('/ai/conversations'),
  getMessages: (conversationId: string) =>
    api.get<AiMessageListResult>(`/ai/conversations/${conversationId}/messages`),
  // 14 §9 v1.1：硬删除会话（消息 DB 级联），无回收站语义
  removeConversation: (conversationId: string) =>
    api.delete<void>(`/ai/conversations/${conversationId}`),
};

/**
 * POST /ai/ask：SSE 流式问答。
 * - 错误按 client.ts 的 ApiError shape 归一，配额超限（QUOTA_EXCEEDED_AI）等
 *   业务码由调用方按 code 分支（弹升级引导）
 * - 2xx 后逐帧解析 AiStreamEvent 回调 onEvent
 * - signal：组件卸载 / 新提问时中断（AbortController）
 */
export async function askStream(
  // 直接吃 shared 契约：conversationId 是 optional（省略 = 新建会话），
  // 手写内联类型会把 optional 写成必填，调用方只能塞 '' 兜底（422）
  input: AiAskInput,
  onEvent: (event: AiStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  // 动态引入 store：stores/auth 自身依赖 ./client（api 实例），而本模块在顶层也
  // import 了 client——静态引入会造成 client ↔ store 的循环依赖；推迟到调用时
  // 求值既断开环，也让 token / tenantId 取的是请求那一刻的最新值而非模块加载时的快照
  const { useAuthStore } = await import('@/stores/auth');
  const { useTenantStore } = await import('@/stores/tenant');
  const token = useAuthStore.getState().accessToken;
  const tenantId = useTenantStore.getState().currentTenantId;

  const res = await fetch(`${API_BASE}/ai/ask`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // 裸 fetch 拿不到 client.ts 拦截器的自动注入，鉴权/租户头必须手拼——
      // 与 client.ts 请求拦截器完全同源：Bearer JWT + X-Tenant-Id
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(tenantId ? { 'X-Tenant-Id': tenantId } : {}),
    },
    body: JSON.stringify(input),
    // signal 透传 AbortController：组件卸载 / 发起新提问时中断旧流，
    // 中断后 fetch 抛 AbortError，调用方按需忽略
    signal,
  });
  if (!res.ok) {
    // 非 2xx（超限 403 / 校验 422 等）时后端还是 JSON 错误信封，不是 SSE 流：
    // 按 client.ts 的 ApiError shape 归一，调用方按 code 分支（弹升级引导等）
    const body = (await res.json()).catch(() => null) as {
      error?: { code: string; message: string };
    };
    const error: ApiError = {
      code: body?.error?.code ?? String(res.status),
      message: body?.error?.message ?? '请求失败，请稍后重试',
      httpStatus: res.status,
    };
    throw error;
  }
  // 201 + SSE 头已到达；body 理论上恒非空（res.ok 已保证），防御式兜一层
  if (!res.body) {
    throw { code: 'UNKNOWN', message: '响应流为空', httpStatus: res.status } as ApiError;
  }
  // 消费 SSE 流：res.body 是字节流，帧解析（半帧缓冲）在 sse.ts；
  // 这里只负责把每帧的 data 行 JSON 反序列化成 AiStreamEvent 判别联合
  await consumeSse(res.body, (frame) => {
    try {
      onEvent(JSON.parse(frame.data) as AiStreamEvent);
    } catch {
      // 坏帧忽略：流式链路上单帧损坏不该中断整次回答
    }
  });
}
