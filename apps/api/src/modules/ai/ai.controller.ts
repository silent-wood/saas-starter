import { Body, Controller, Delete, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import {
  type AiAskInput,
  aiAskSchema,
  type AiConversationListResult,
  aiDocumentBindSchema,
  aiDocumentQuerySchema,
  type AiDocumentListResult,
  type AiDocumentQuery,
  type AiMessageListResult,
  type AiUsage,
  type AiDocument,
  type AiDocumentBindInput,
  type AiStreamEvent,
  AUDIT_ACTIONS,
} from '@saas/shared';
import type { Response } from 'express';
import { AiService } from './ai.service.ts';
import { Roles } from '../../common/decorators/roles.decorator.ts';
import { type AuthenticatedRequest } from '../../common/types/authenticated-request.ts';
import { Audit } from '../../common/decorators/audit.decorator.ts';
import { Throttle } from '@nestjs/throttler';
import { tenantContext } from '../../prisma/tenant.extension.ts';

/** SSE 线格式：event + data 两行一帧，空行结束。JSON.stringify 塞进 data 行 */
function serializeSse(event: AiStreamEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event)}\n\n`;
}

@Controller('ai')
export class AiController {
  constructor(private readonly ai: AiService) {}

  @Post('documents')
  @Roles('owner', 'admin')
  bindDocument(
    @Body({ schema: aiDocumentBindSchema }) body: AiDocumentBindInput,
    @Req() req: AuthenticatedRequest,
  ): Promise<AiDocument> {
    return this.ai.bindDocument(body, req.user.sub);
  }

  @Get('documents')
  listDocuments(
    // @Query({ schema }) 是 Nest 12 的 zod 校验写法（同 resources 模块）：
    // 不传 schema 就完全没有运行时校验
    @Query({ schema: aiDocumentQuerySchema }) query: AiDocumentQuery,
  ): Promise<AiDocumentListResult> {
    return this.ai.listDocuments(query);
  }

  @Delete('documents/:id')
  @Roles('owner', 'admin')
  @Audit(AUDIT_ACTIONS.AI_DOCUMENT_DELETE, { objectIdParam: 'id' })
  removeDocument(@Param('id') id: string) {
    return this.ai.removeDocument(id);
  }
  @Get('usage')
  getUsage(): Promise<AiUsage> {
    return this.ai.getUsage();
  }

  @Get('conversations')
  listConversations(@Req() req: AuthenticatedRequest): Promise<AiConversationListResult> {
    return this.ai.listConversations(req.user.sub);
  }

  @Get('conversations/:id/messages')
  listMessages(
    @Param('id') conversationId: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<AiMessageListResult> {
    return this.ai.listMessages(req.user.sub, conversationId);
  }

  /**
   * 删除会话（14 §9 v1.1）：硬删除会话与消息（DB 级联）。
   * 不加 @Roles——会话是用户级数据，本人即可删（与 GET conversations 同口径）；
   * 不记 @Audit——用户级轻数据无合规语义（14 §9 决策 5）。
   */
  @Delete('conversations/:id')
  removeConversation(
    @Param('id') conversationId: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<void> {
    return this.ai.removeConversation(req.user.sub, conversationId);
  }

  /**
   * SSE 流式问答（D-03：POST + text/event-stream，不用 GET + EventSource——
   * EventSource 带不了 Authorization header，JWT 体系下不可用）。
   *
   * 时序纪律：①先预扣配额（超限 403 在 SSE 头打开之前抛出，走统一错误信封，
   * 前端才能按 code 分支提示升级）；②头打开后业务失败一律走 error 帧，不再抛异常。
   * 201 + text/event-stream（方案 §5）。@Res() 直写同 download 模式，不套信封。
   */
  @Post('ask')
  // 限流 10 次/分钟：问答是真调 LLM 的花钱接口，防脚本刷；与全局默认限流叠加
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async ask(
    @Body({ schema: aiAskSchema }) body: AiAskInput,
    @Req() req: AuthenticatedRequest,
    // @Res() 用 Express 原生响应直写：Nest 的拦截器/异常过滤器只认返回值，
    // SSE 的帧是边产边写、没有「最终返回值」，直写才能绕开信封包装（同 download 模式）
    @Res() res: Response,
  ): Promise<void> {
    // AsyncLocalStorage 里的租户 id（守卫链已解析 JWT + X-Tenant-Id 并注入）；
    // 预扣配额与后续 ask 业务共用同一份，避免两次取值不一致
    const tenantId = tenantContext.getStore()?.tenantId ?? '';
    // 两段式时序第一步：预扣必须在 SSE 头打开【之前】——超限 403 此时还是普通
    // JSON 响应（走统一错误信封），前端按 code=QUOTA_EXCEEDED_AI 弹升级引导；
    // 头一旦打开，HTTP 状态码已 201 落定，就只能用 error 帧传错误了
    await this.ai.reserveOrThrow(tenantId);

    // 两段式时序第二步：以下开始是 SSE 头，此后任何失败只能走 error 帧
    res.status(201);
    // text/event-stream：SSE 协议标识，前端按帧（event + data + 空行）解析
    res.setHeader('Content-Type', 'text/event-stream');
    // no-cache：禁用任何中间层缓存，流式响应必须实时透传
    res.setHeader('Cache-Control', 'no-cache');
    // X-Accel-Buffering: no——nginx 反代默认会攒够 buffer 再转发（响应缓冲），
    // 不禁用的话 delta 帧会被攒成一坨一次性到达，前端「打字机」变「顿悟」
    res.setHeader('X-Accel-Buffering', 'no');
    // 立刻把头冲给客户端：让前端尽早收到 201 并开始等待帧，而不是等首帧生成完
    res.flushHeaders();
    try {
      // ask 内部全程只通过 emit 回调输出：每个事件点立即序列化成一帧写回，
      // 不缓存、不合并——SSE 的价值就在帧的实时性
      await this.ai.ask(body, req.user.sub, tenantId, (event) => {
        res.write(serializeSse(event));
      });
    } finally {
      // 业务成功或抛错都要关流：不关的话前端 fetch 会一直挂到超时
      res.end();
    }
  }
}
