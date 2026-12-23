import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { SseEventType } from '@saas/shared';
import type { Response } from 'express';

interface SseEvent {
  type: SseEventType;
  payload: unknown;
}

/** SSE 线格式（与 ai.controller 的 serializeSse 同款）：event + data 两行一帧，空行结束 */
function serializeSse(event: SseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`;
}
/**
 * SSE 连接注册表（19 方案 §4.2）。
 *
 * 三层 Map：tenantId → userId → Set<Response>。中间 userId 层是为定向推送
 * （notification 只达接收者本人），租户级广播（resources.changed 等）遍历两层。
 * 注销只由 res 自己的 close 事件驱动——连接异常断开时 controller 生命周期
 * 钩子不触发，靠「handler 结束时清理」必然泄漏（AC-09）。
 */
@Injectable()
export class SseHubService implements OnModuleDestroy {
  private readonly logger: Logger = new Logger(SseHubService.name);
  private readonly tenants = new Map<string, Map<string, Set<Response>>>();
  /** 单一定时器驱动全部连接的 heartbeat: 每连接一个 timer 在并发下放大成性能问题 */
  private heartbeatTimer: NodeJS.Timeout | null = null;
  static readonly HEARTBEAT_INTERVAL_MS = 30_000;

  /**
   * 注册一条连接，内部挂 close 钩子；返回的注销函数供显式调用（onModuleDestroy）。
   * 空集合逐层回收，避免长寿命进程的 Map 键无限累积。
   */
  resigter(tenantId: string, userId: string, res: Response): () => void {
    let users = this.tenants.get(tenantId);
    if (!users) {
      users = new Map();
      this.tenants.set(tenantId, users);
    }
    let connections = users.get(userId);
    if (!connections) {
      connections = new Set();
      users.set(userId, connections);
    }
    connections.add(res);
    this.ensureHeartbeat();
    res.on('close', () => this.unregister(tenantId, userId, res));
    return () => this.unregister(tenantId, userId, res);
  }

  /** 定向推送：只写目标用户的连接。集合为空直接返回（不报错不落日志，AC-02） */
  publishToUser(tenantId: string, userId: string, event: SseEvent): void {
    const connections = this.tenants.get(tenantId)?.get(userId);
    if (!connections) return;
    const frame = serializeSse(event);
    for (const res of [...connections]) this.writeOrDrop(tenantId, userId, res, frame);
  }

  /** 同租户广播：全部用户的全部连接（AC-03/AC-10 的范围语义由 tenantId key 保证） */
  publishToTenant(tenantId: string, event: SseEvent): void {
    const users = this.tenants.get(tenantId);
    if (!users) return;
    const frame = serializeSse(event);
    for (const [userId, connections] of [...users]) {
      for (const res of [...connections]) this.writeOrDrop(tenantId, userId, res, frame);
    }
  }

  /**
   * 给全部连接写一帧 heartbeat。公开而非私有：e2e 直调它触发一帧（AC-05），
   * 不真的等 30s——测试等待时间是 30s 定时器的直接函数没有意义。
   */
  heartbeatOnce(): void {
    const frame = 'event: heartbeat\ndata: {}\n\n';
    for (const [tenantId, users] of [...this.tenants]) {
      for (const [userId, connections] of [...users]) {
        for (const res of [...connections]) this.writeOrDrop(tenantId, userId, res, frame);
      }
    }
  }

  /** 观测口：某租户当前存活连接数（e2e AC-09 残留断言用） */
  connectionCount(tenantId: string): number {
    let total = 0;
    for (const connections of this.tenants.get(tenantId)?.values() ?? []) {
      total += connections.size;
    }
    return total;
  }

  onModuleDestroy(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const users of this.tenants.values()) {
      for (const connections of users.values()) {
        for (const res of connections) res.end();
      }
    }
    this.tenants.clear();
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(
      () => this.heartbeatOnce(),
      SseHubService.HEARTBEAT_INTERVAL_MS,
    );
    // unref: heartbeat 纯保活，不阻止进程退出
    this.heartbeatTimer.unref();
  }

  private unregister(tenantId: string, userId: string, res: Response): void {
    const users = this.tenants.get(tenantId);
    const connections = users?.get(userId);
    if (!connections) return;
    connections.delete(res);
    if (connections.size === 0) users?.delete(userId);
    if (users?.size === 0) this.tenants.delete(tenantId);
    // 全部连接清空后停掉定时器：空转 timer 是无意义唤醒
    if (this.tenants.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** 写前检查 writable 对端已断（close 尚未触发） 或 write 抛错 当场注销 */
  private writeOrDrop(tenantId: string, userId: string, res: Response, frame: string): void {
    if (res.writableEnded || res.destroyed) {
      this.unregister(tenantId, userId, res);
      return;
    }
    try {
      res.write(frame);
    } catch (err) {
      this.logger.warn(`SSE 写帧失败，注销连接 userId = ${userId}: ${err as Error}`);
      this.unregister(tenantId, userId, res);
    }
  }
}
