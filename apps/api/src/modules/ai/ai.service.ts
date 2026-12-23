import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { STORAGE, StorageAdapter } from '../../common/storage/storage.service.ts';
import { AiLlmService, SIM_THRESHOLD } from './ai-llm.service.ts';
import { QueueService } from '../../common/queue/queue.service.ts';
import { tenantContext } from '../../prisma/tenant.extension.ts';
import {
  AiAskInput,
  AiCitation,
  AiConversationListResult,
  AiDocument,
  AiDocumentBindInput,
  AiDocumentListResult,
  AiDocumentQuery,
  AiMessageListResult,
  AiStreamEvent,
  AiUsage,
  ERROR_CODES,
  FILE_TYPE_MIME_MAP,
} from '@saas/shared';
import { Prisma } from '../../generated/prisma/client.ts';
import { ingestDocument } from './ingest.ts';
import { QuotaService } from './quota.service.ts';
import { SseHubService } from '../events/sse-hub.service.ts';

@Injectable()
export class AiService {
  private readonly logger: Logger = new Logger(AiService.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    @Inject(STORAGE) private readonly storage: StorageAdapter,
    private readonly llm: AiLlmService,
    private readonly quota: QuotaService,
    private readonly queue: QueueService,
    private readonly hub: SseHubService,
  ) {}

  /** 当前租户 id。所有需要显式租户字段的调用点统一走这里（守卫链已保证非空） */
  private tenantId(): string {
    return tenantContext.getStore()?.tenantId ?? '';
  }

  // ─────────────────────────────────────────────────────────
  // 文档管理（D-10：上传/删除 owner/admin 在 controller @Roles 上限）
  // ─────────────────────────────────────────────────────────
  /**
   * 绑定 knowledge 文件并启动摄入（14 §3 第一步）。fileId 必须是本租户
   * purpose=knowledge 且已 ready 的文件——purpose 收紧防 attachment 混入，
   * ready 收紧防「绑了还没传完的 pending 行」；查不到与「文件不存在」同语义 404。
   * 重复绑定幂等返回（防双击重复摄入）。队列降级时同步执行同一份管线（D-05）。
   */
  async bindDocument(input: AiDocumentBindInput, userId: string): Promise<AiDocument> {
    const file = await this.prisma.file.findFirst({
      where: { id: input.fileId, purpose: 'knowledge', status: 'ready' },
    });
    if (!file) {
      throw new NotFoundException({
        code: ERROR_CODES.FILE_NOT_FOUND,
        message: '知识库文件不存在或未完成上传',
      });
    }
    const existing = await this.prisma.aiDocument.findFirst({
      where: { fileId: file.id },
    });
    if (existing) return this.toDocument(existing, file.originalName);

    const doc = await this.prisma.aiDocument.create({
      data: {
        // tenant extension 只在查询/更新时自动注入租户，create 的必填标量
        // 仍需显式传（缺了 Prisma 的 Exact 类型直接不匹配）
        tenantId: this.tenantId(),
        fileId: file.id,
        uploadedBy: userId,
      },
    });

    const queued = await this.queue.enqueueAiIngest({ documentId: doc.id });
    if (!queued) {
      // 队列降级：同步执行（D-05）。管线内部自带 try/catch，失败落 failed 不上抛
      await ingestDocument(this.prisma, this.storage, this.llm, doc.id);
    }

    const fresh = await this.prisma.aiDocument.findUniqueOrThrow({ where: { id: doc.id } });
    // 摄入终态推送（19 AC-04）：队列降级的同步路径在这里直接得知终态；
    // Worker 路径由 ai-ingest.processor 同款补丁负责，两处口径一致
    if (fresh.status === 'ready' || fresh.status === 'failed') {
      this.hub.publishToTenant(fresh.tenantId, {
        type: 'ai.document.ready',
        payload: { documentId: fresh.id, status: fresh.status as 'ready' | 'failed' },
      });
    }
    return this.toDocument(fresh, file.originalName);
  }

  /**
   * 文档列表（fileName join files，16 §4）。where 恒为对象——无 where 的 findMany
   * 会被租户扩展当 create 注入 data（14 §8-6），漏了就是运行时 PrismaClientValidationError；
   * keyword 过滤走 file.originalName 关系，租户隔离由扩展自动注入的 tenantId 承担，
   * 不受关系过滤影响。原文件已删的文档 relation 为 null，带关键词时命中不了、
   * 无关键词时照常显示「已删除文件」（16 §4.3，onDelete: Cascade 下属罕见兜底）。
   */
  /**
   * 文档列表（v1.2：页码分页 + keyword/fileType 过滤 + 时间/大小排序）。
   * 显式 `where: {}` 基底——无 where 的 findMany 会被租户扩展当 create 注入 data
   * （14 §8-6），漏了就是运行时 PrismaClientValidationError。
   */
  async listDocuments(query: AiDocumentQuery): Promise<AiDocumentListResult> {
    const { keyword, page, pageSize, fileType, sortBy, sortOrder } = query;
    // 可选过滤先组 file 关系的内层 where 再统一包一层——直接在 where 上拼两次
    // `...{ file: ... }` 会键覆盖（第二个 file 把第一个吞掉）；
    // fileType 经 shared 映射展开为 mimeType in（同一类型的 MIME 变体一并命中）
    const fileWhere: Prisma.FileWhereInput = {
      ...(keyword ? { originalName: { contains: keyword, mode: 'insensitive' as const } } : {}),
      ...(fileType ? { mimeType: { in: FILE_TYPE_MIME_MAP[fileType] } } : {}),
    };
    const where: Prisma.AiDocumentWhereInput =
      Object.keys(fileWhere).length > 0 ? { file: { is: fileWhere } } : {};
    // 排序：sizeBytes 位于 files 表，走 Prisma 关系排序；孤文档 NULL 的排位由 PG 语义决定
    const orderBy: Prisma.AiDocumentOrderByWithRelationInput =
      sortBy === 'sizeBytes' ? { file: { sizeBytes: sortOrder } } : { createdAt: sortOrder };
    // count 与 findMany 并发（对齐 resources.list 先例）：互不依赖，串行耗时翻倍；
    // 两者间若有写入 total 与列表可能差一两条，分页列表接受这点误差
    const [total, rows] = await Promise.all([
      this.prisma.aiDocument.count({ where }),
      this.prisma.aiDocument.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const files = await this.prisma.file.findMany({
      where: { id: { in: rows.map((r) => r.fileId) } },
      select: {
        id: true,
        originalName: true,
        sizeBytes: true,
        mimeType: true,
        uploader: { select: { nickname: true } },
      },
    });
    const fileById = new Map(files.map((f) => [f.id, f]));
    return {
      documents: rows.map((r) => {
        const file = fileById.get(r.fileId);
        return this.toDocument(r, file?.originalName ?? '已删除文件', file);
      }),
      total,
    };
  }

  /** 删除文档：chunks 由 onDelete: Cascade 级联；原 files 文件保留（D-04） */
  async removeDocument(id: string): Promise<void> {
    const doc = await this.prisma.aiDocument.findFirst({ where: { id } });
    if (!doc) {
      throw new NotFoundException({ code: ERROR_CODES.NOT_FOUND, message: '文档不存在' });
    }
    await this.prisma.aiDocument.delete({ where: { id } });
  }

  private toDocument(
    row: {
      id: string;
      fileId: string;
      status: string;
      chunkCount: number;
      errorMessage: string | null;
      createdAt: Date;
    },
    fileName: string,
    // 孤文档（原文件已删）时为 undefined：大小/类型/上传者无源可取，统一 null
    file?: { sizeBytes: number; mimeType: string; uploader: { nickname: string } | null },
  ): AiDocument {
    return {
      id: row.id,
      fileId: row.fileId,
      fileName,
      status: row.status as AiDocument['status'],
      chunkCount: row.chunkCount,
      errorMessage: row.errorMessage,
      createdAt: row.createdAt.toISOString(),
      sizeBytes: file?.sizeBytes ?? null,
      mimeType: file?.mimeType ?? null,
      uploaderName: file?.uploader?.nickname ?? null,
    };
  }

  // ─────────────────────────────────────────────────────────
  // 用量（15 §6）
  // ─────────────────────────────────────────────────────────
  async getUsage(): Promise<AiUsage> {
    return this.quota.getUsage(this.tenantId());
  }

  /** 预扣配额，超限抛 403 （SSE 尚未开始，走统一错误信封）。文案含升级引导 */
  async reserveOrThrow(tenantId: string): Promise<void> {
    const ok = await this.quota.reserve(tenantId);
    if (ok) return;
    const usage = await this.quota.getUsage(tenantId);
    throw new ForbiddenException({
      code: ERROR_CODES.QUOTA_EXCEEDED_AI,
      message: `本月 AI 问答次数已用尽 （${usage.used / usage.limit}），可升级套餐或等待次月重置`,
    });
  }

  // ─────────────────────────────────────────────────────────
  // 会话与历史
  // ─────────────────────────────────────────────────────────
  async listConversations(userId: string): Promise<AiConversationListResult> {
    const rows = await this.prisma.aiConversation.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
    return {
      conversations: rows.map((r) => ({
        id: r.id,
        title: r.title,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  }

  /** 历史回读（AC-6）：会话必须属于本人——他人的会话与「不存在」同一 404，不泄露存在性 */
  async listMessages(userId: string, conversationId: string): Promise<AiMessageListResult> {
    const conv = await this.prisma.aiConversation.findFirst({
      where: { id: conversationId, userId },
    });
    if (!conv) {
      throw new NotFoundException({ code: ERROR_CODES.NOT_FOUND, message: '会话不存在' });
    }
    const rows = await this.prisma.aiMessage.findMany({
      where: { conversationId, userId },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    return {
      messages: rows.map((r) => ({
        id: r.id,
        role: r.role,
        content: r.content,
        status: r.status,
        citations: (r.citations as AiCitation[] | null) ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /**
   * 删除会话（14 §9 v1.1）：硬删除，无回收站语义。
   * 归属校验同 listMessages——他人的会话与「不存在」同一 404，不泄露存在性。
   * 消息不经显式 deleteMany：ai_messages 的 FK 已是 ON DELETE CASCADE
   * （m4_ai_domain 迁移），删会话由数据库级联清消息，单语句即可。
   */
  async removeConversation(userId: string, conversationId: string): Promise<void> {
    const conv = await this.prisma.aiConversation.findFirst({
      where: { id: conversationId, userId },
    });
    if (!conv) {
      throw new NotFoundException({ code: ERROR_CODES.NOT_FOUND, message: '会话不存在' });
    }
    await this.prisma.aiConversation.delete({ where: { id: conv.id } });
  }

  // ─────────────────────────────────────────────────────────
  // 问答（SSE，D-03/D-06/D-07/D-08）
  // ─────────────────────────────────────────────────────────

  /**
   * 流式问答主体。controller 已预扣配额并打开 SSE 头，本方法只负责业务：
   * 会话归属 → 落两条消息 → 检索 → citation 帧 → 流式 delta → done（回填 + 余量）。
   * 任何失败：assistant 消息落 failed + 配额回退 + error 终帧（AC-4，失败不白扣）。
   */
  async ask(
    input: AiAskInput,
    userId: string,
    tenantId: string,
    emit: (event: AiStreamEvent) => void,
  ): Promise<void> {
    let assistantId = '';
    try {
      // 会话归属校验：指定 conversationId 必须命中「本租户 + 本人」的会话。
      // findFirst 而非 findUnique + where{userId,id} 双条件——他人的会话与
      // 不存在的会话返回同样的 404，不泄露「会话存在但不属于你」的信息
      let conversation = input.conversationId
        ? await this.prisma.aiConversation.findFirst({
            where: { id: input.conversationId, userId },
          })
        : null;
      if (input.conversationId && !conversation) {
        throw new NotFoundException({
          code: ERROR_CODES.NOT_FOUND,
          message: '会话不存在',
        });
      }
      // 省略 conversationId = 新会话：标题取首问前 100 字（列表展示用），
      // 列 schema 是 VarChar(100)，slice 防超长插入报错
      conversation ??= await this.prisma.aiConversation.create({
        data: { tenantId, userId, title: input.question.slice(0, 100) },
      });

      // 先落 user 消息：这一步必须发生在任何可能失败的环节（检索/生成）之前，
      // 保证「用户问了什么」永远有据可查；成功即 succeeded（提问本身不会失败）
      await this.prisma.aiMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          userId,
          role: 'user',
          content: input.question,
          status: 'succeeded',
        },
      });

      // assistant 占位行：先建 streaming 状态的空行拿到 id，流式过程中前端
      // 用的 messageId 就是它；结束后回填。失败时按这个 id 把行改成 failed
      const assistant = await this.prisma.aiMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          userId,
          role: 'assistant',
          content: '',
          status: 'streaming',
        },
      });
      assistantId = assistant.id;

      // 检索（D-06）：问题向量 → pgvector 余弦 topK。$queryRaw 不经过租户扩展，
      // tenant_id 过滤必须写死在 SQL 里——宁粗勿漏（有 sql-scope.spec 静态锁）
      const [qvec] = await this.llm.embed([input.question]);
      // pgvector 的向量字面量就是 JSON 数组形态 '[0.1,0.2,...]'，直接 stringify；
      // 注意只能拼成 ${literal}::vector（Unsupported 列没法走 Prisma 参数化写入）
      const literal = JSON.stringify(qvec);
      const rows = await this.prisma.$queryRaw<
        Array<{ id: string; document_id: string; content: string; distance: number }>
      >`
        SELECT "id", "document_id", "content", embedding <=> ${literal}::vector AS distance
        FROM "ai_chunks"
        WHERE "tenant_id" = ${tenantId} AND embedding IS NOT NULL
        ORDER BY embedding <=> ${literal}::vector
        LIMIT ${this.llm.retrievalTopK}
      `;
      // <=> 是余弦【距离】（0 = 完全相同，越大越不相关）；score = 1 - 距离
      // 转回「相似度」语义给前端展示。excerpt 截 300 字防引用卡片过长
      const citations: AiCitation[] = rows
        .map((r) => ({
          documentId: r.document_id,
          chunkId: r.id,
          score: 1 - Number(r.distance),
          excerpt: r.content.slice(0, 300),
        }))
        // 阈值过滤（SIM_THRESHOLD=0.15）：距离太远的片段说明知识库里没有
        // 真相关内容，塞给模型只会诱导编造，不如让回答明说「资料不足」
        .filter((c) => c.score >= SIM_THRESHOLD);

      // citation 帧先发：前端拿到引用卡片就能渲染骨架，delta 还在生成中
      emit({
        event: 'citation',
        conversationId: conversation.id,
        messageId: assistant.id,
        citations,
      });
      // 回答：真调流式 / devMode 模板（D-02）。devMode 也记 succeeded（14 §8-4，
      // 额度耗尽流程本地可演示）；contextBlocks 用 excerpt 原文喂模型
      let answer = '';
      const excerpts = citations.map((c) => c.excerpt);
      if (this.llm.chatReady) {
        // async generator 逐 delta 消费：每个增量立刻 emit 成 delta 帧，
        // 攒批会让打字机效果退化。answer 同步累积，流完一次性回填库
        for await (const delta of this.llm.streamAnswer(input.question, excerpts)) {
          answer += delta;
          emit({ event: 'delta', text: delta });
        }
      }
      // 兜底：chatReady 但真调失败抛错走 catch；走到这里 answer 仍为空的
      // 只有 devMode（streamAnswer 直接 return 不产出）——用模板回答保链路可演示
      if (!answer) {
        answer = this.llm.templateAnswer(input.question, excerpts);
        emit({ event: 'delta', text: answer });
      }

      // 终态回填：content 全文 + citations 存 JSON 列（历史回读时前端直接渲染）。
      // 空引用存 Prisma.DbNull 而不是 []——「没检索到」和「引用为空列表」语义一致
      await this.prisma.aiMessage.update({
        where: { id: assistant.id },
        data: {
          content: answer,
          status: 'succeeded',
          citations: citations.length ? (citations as Prisma.InputJsonValue) : Prisma.DbNull,
        },
      });
      // done 终帧：前端凭它收尾（关闭 loading、启用输入框），余量随帧下发
      // 免一次额外 GET /ai/usage 往返
      emit({
        event: 'done',
        messageId: assistant.id,
        usage: await this.quota.getUsage(tenantId),
      });
    } catch (err) {
      this.logger.error(`ask 失败 userId=${userId}`, err as Error);
      // 失败回退预扣（D-08）：used > 0 条件 decrement 天然幂等，重复回退不会扣穿
      await this.quota.refund(tenantId);
      if (assistantId) {
        // assistant 行改 failed；.catch 吞掉二次失败（连库都挂了时别让回填
        // 报错盖掉主错误），页面表现 = 该条 assistant 消息不出现在历史里
        await this.prisma.aiMessage
          .update({ where: { id: assistantId }, data: { status: 'failed', content: '' } })
          .catch(() => undefined);
      }
      // error 是失败终帧（AC-4）：流已打开，HTTP 状态救不了，前端按帧收尾。
      // 统一 AI_DEGRADED 文案——不把内部错误细节（LSD key、SQL）漏给客户端
      emit({
        event: 'error',
        code: ERROR_CODES.AI_DEGRADED,
        message: 'AI 服务暂不可用，请稍后重试',
      });
    }
  }
}
