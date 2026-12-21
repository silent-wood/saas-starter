import { Logger } from '@nestjs/common';
import { createRequire } from 'node:module';
import { StorageAdapter } from '../../common/storage/storage.service.ts';
import { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { AiLlmService } from './ai-llm.service.ts';
import { chunkText } from './chunk-text.ts';

const logger = new Logger('ai-ingest');

// pdf-parse v2 是 ESM 重写版：v1 的默认函数导出（pdfParse(buffer)）已删，
// 改为命名导出 PDFParse 类。包自带 CJS 入口，createRequire 直取类引用，
// 绕开 ESM 互操作与 d.ts 两件事；类型用手写最小接口（只依赖用到的两个方法）
const require = createRequire(import.meta.url);
interface PdfParser {
  getText(): Promise<{ text: string }>;
  destroy(): Promise<void>;
}
const { PDFParse } = require('pdf-parse') as {
  PDFParse: new (options: { data: Buffer }) => PdfParser;
};

/** 读取知识库原文： local 直读；COS 的 readFile 暂未实现，走预签名 GET 拉回 */
async function readOriginal(storage: StorageAdapter, objectKey: string): Promise<Buffer> {
  // local 模式：直接磁盘读，零网络开销
  if (storage.mode === 'local') return storage.readFile(objectKey);
  // COS 模式：现生成 10 分钟有效的预签名 GET，再 fetch 拉回内存——
  // 服务端没有「直接读对象」的 SDK 流式接口封装时，预签名 URL 是最省事的通道
  const url = await storage.presignGet(objectKey, 600);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`原文件拉取失败 HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 抽文本（D-04）：txt/md 按 UTF-8；pdf 用 pdf-parse v2（类 API） */
async function extractText(buffer: Buffer, mimeType: string): Promise<string> {
  // mime 类型来自上传时客户端声明 + 服务端嗅探的 files.mimeType
  if (mimeType === 'application/pdf') {
    // v2 用法：先实例化（data 传 buffer），getText() 抽全文，finally 里 destroy()——
    // destroy 释放 pdf.js worker 线程，漏了每次摄入泄漏一个。.text 每页末尾
    // 带 "-- N of M --" 页脚标，对后续切分无实质影响
    const parser = new PDFParse({ data: buffer });
    try {
      return (await parser.getText()).text;
    } finally {
      await parser.destroy();
    }
  }
  return buffer.toString('utf8');
}

/**
 * 摄入管线（14 §3）：读原文 → 抽文本 → 切分 → 批量向量化 → 落库 → 回填状态。
 * 队列 Worker 与队列降级的同步路径共用同一份函数（D-05）。
 *
 * Worker 内没有租户上下文（AsyncLocalStorage 无 store），租户扩展对白名单模型
 * 放行——这里按主键直查、显式带 tenantId 写入属预期，不是漏隔离：
 * documentId 来自服务端任务数据（enqueueAiIngest），不可伪造。
 */
export async function ingestDocument(
  prisma: ExtendedPrismaClient,
  storage: StorageAdapter,
  llm: AiLlmService,
  documentId: string,
): Promise<void> {
  const doc = await prisma.aiDocument.findUnique({
    where: { id: documentId },
    select: { id: true, tenantId: true, fileId: true },
  });
  if (!doc) return; // 行已被删（用户上传后立刻删除）：任务作废
  try {
    const file = await prisma.file.findUnique({
      where: { id: doc.fileId },
      select: { objectKey: true, mimeType: true },
    });
    if (!file) throw new Error('知识库文件不存在');
    // 管线五步的内存态流转：原文 buffer → text 全文 → chunks 切片数组 →
    // vectors 对齐索引的向量数组——vectors[i] 对应 chunks[i]，靠 embed 的
    // index 排序保证（见 ai-llm.service 的 embed）
    const buffer = await readOriginal(storage, file.objectKey);
    const text = await extractText(buffer, file.mimeType);
    const chunks = chunkText(text);
    // 扫描件（图片型 PDF）抽不出文本：明确落 failed 并给出可操作的 errorMessage
    if (chunks.length === 0) throw new Error('文档没有可索引的文本内容');
    const vectors = await llm.embed(chunks);

    // 先落数据行再回填向量：embedding 是 Unsupported 列，Prisma 无法写入，
    // 走 $executeRaw 参数化 UPDATE。JSON.stringify(number[]) 正是 pgvector 的
    // 文本字面量格式 '[0.1,0.2,...]'；tokenCount 为近似估算（约 4 字符/ token）
    for (let i = 0; i < chunks.length; i++) {
      // 逐片 create 而非 createMany：必须先拿到每片的自增 id，
      // 向量 UPDATE 的 WHERE 才有主键可挂；量级（演示场景 ≤ 百片）可接受
      const chunk = await prisma.aiChunk.create({
        data: {
          tenantId: doc.tenantId,
          documentId: doc.id,
          seq: i,
          content: chunks[i],
          // 粗估 4 字符 ≈ 1 token（中英混合经验值），仅供展示不做精确计费
          tokenCount: Math.max(1, Math.ceil(chunks[i].length / 4)),
        },
        select: { id: true },
      });
      const literal = JSON.stringify(vectors[i]);
      // ::vector 显式转型：pg 扩展的类型要从文本字面量构造；
      // WHERE 挂主键，幂等（重复执行也只写这一行）
      await prisma.$executeRaw`UPDATE "ai_chunks" SET embedding = ${literal}::vector WHERE id = ${chunk.id}`;
    }

    // 终态回填 ready：前端轮询 /ai/documents 列表看这个状态；chunkCount
    // 供列表展示「已索引 N 片」。errorMessage 清 null 抹掉上次失败的残留
    await prisma.aiDocument.update({
      where: { id: doc.id },
      data: { status: 'ready', chunkCount: chunks.length, errorMessage: null },
    });
  } catch (err) {
    logger.error(`摄入失败 documentId=${documentId}`, err as Error);
    // 失败终态： errorMessage 截 500——列是 VarChar(500)，超长插入会整笔失败
    await prisma.aiDocument.update({
      where: { id: doc.id },
      data: { status: 'failed', errorMessage: (err as Error).message.slice(0, 500) },
    });
  }
}
