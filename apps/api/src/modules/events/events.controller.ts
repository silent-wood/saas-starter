import { Controller, Get, Req, Res } from '@nestjs/common';
import type { AuthenticatedRequest } from '../../common/types/authenticated-request.ts';
import type { Response } from 'express';
import { SseHubService } from './sse-hub.service.ts';
import { tenantContext } from '../../prisma/tenant.extension.ts';

/**
 * SSE 长连接端点（19 方案 §4.1）。
 *
 * 认证与租户校验完全复用全局守卫链（Throttler → JwtAuth → Tenant），
 * 不标 @SkipTenant——前端 fetch 显式带 Authorization + X-Tenant-Id（EventSource
 * 带不了自定义头的限制不存在），守卫语义与普通接口完全一致：无凭证 401、
 * 无 membership / 跨租户头 403，错误发生在 SSE 头打开之前，走统一错误信封。
 *
 * 头打开后 @Res() 直写（同 ai/ask 的两段式纪律）：注册进 hub 即返回，
 * 后续帧全部由 hub 统一写出；断开清理由 register 内部挂的 res.on('close') 负责。
 */
@Controller('events')
export class EventsController {
  constructor(private readonly hub: SseHubService) {}

  @Get('stream')
  stream(@Req() req: AuthenticatedRequest, @Res() res: Response) {
    // ALS 里的租户 id（TenantGuard 已校验 membership）。捕获字符串值而非上下文
    // 引用——请求结束后 AsyncLocalStorage 的 store 会失效，长连接期间只用到 id
    const tenantId = tenantContext.getStore()?.tenantId;
    res.status(200);
    // text/event-stream: SSE 协议标识
    res.setHeader('Content-Type', 'text/event-stream');
    // no-cache: 禁止任何中间层缓存
    res.setHeader('Cache-Control', 'no-cache');
    // HTTP/1.1 长连接语义（Express5默认 keep-alive,显示声明兼容中间代理）
    res.setHeader('Connection', 'keep-alive');
    // nginx 反代默认攒 buffer 再转发，不禁用的话时间帧就被攒成一坨延迟到达
    res.setHeader('X-Accel-Buffering', 'no');
    // 立刻把头冲给客户端：前端 fetch 拿到响应视为「探测成功」
    res.flushHeaders();
    // v1.1：不发 retry 帧（EventSource 专用语义，fetch 消费下无意义）
    this.hub.resigter(tenantId!, req.user.sub, res);
  }
}
