import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import { STORAGE, StorageAdapter } from '../../common/storage/storage.service.ts';
import {
  ERROR_CODES,
  FileMeta,
  FilePresignInput,
  MULTIPART_THRESHOLD,
  MultipartInitInput,
  MultipartInitResult,
  MultipartPartsResult,
} from '@saas/shared';
import { type ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import type { Prisma } from '../../generated/prisma/client.ts';
import { tenantContext } from '../../prisma/tenant.extension.ts';
import { listParts, removeSession, writePart } from './chunk-store.ts';
import { sequentialPartStream } from './sequential-part-stream.ts';
import { Readable } from 'node:stream';
import { EntitlementsService } from '../billing/entitlements.service.ts';
import { requireTenantId } from '../../prisma/tenant.extension.ts';

/** presign / 预签名读写 URL 有效期（方案 AC-03/06：10 分钟） */
export const PRESIGN_TTL_SECONDS = 600;
/** pending 元数据行的存活窗口（AC-12），CleanupService 用同一常量 */
export const PENDING_FILE_TTL_DAYS = 1;

/** mime → 扩展名。originalName 无合法后缀时按它兜底 */
const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/zip': '.zip',
  'text/csv': '.csv',
};

@Injectable()
export class FilesService {
  private readonly logger = new Logger(FilesService.name);
  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    @Inject(STORAGE) private readonly storage: StorageAdapter,
    private readonly entitlements: EntitlementsService,
  ) {}

  /**
   * presign：校验 → 落 pending 行 → 发预签名 PUT（AC-01/03/04）。
   * 事务两段式：objectKey 需要 fileId 参与拼接，而 fileId 由 create 生成——
   * 先 create（objectKey 占位）再 update 补真实 key，两步同一事务保证不残留脏行。
   */
  async presign(
    input: FilePresignInput,
    userId: string,
  ): Promise<{ fileId: string; objectKey: string; uploadUrl: string }> {
    // AC-04：资源必须属本租户且未软删。findFirst 由租户扩展合并 tenantId（白名单已加 File，Resource 原有），
    // 跨租户 resourceId 在这里查不到 → 与「不存在」同一 404，不泄露存在性。
    // avatar/logo 不归属资源，直接放行（resourceId 恒 null）——共享逻辑在 if 外，三种 purpose 同一条路径
    if (input.purpose === 'attachment') {
      const resource = await this.prisma.resource.findFirst({
        where: { id: input.resourceId!, deletedAt: null },
        select: { id: true },
      });
      if (!resource) {
        throw new NotFoundException({
          code: ERROR_CODES.RESOURCE_NOT_FOUND,
          message: '资源不存在',
        });
      }
    }
    // 18 §2 权益联动：存储配额预检——used 为租户文件字节总和，incoming 为本次声明大小。
    // 放在资源校验之后：先判「有没有资格操作这个资源」（404 不泄露），再判配额（403）
    await this.entitlements.assertStorageQuota(requireTenantId(), input.sizeBytes);

    // 扩展名：优先 originalName 的合法后缀，否则按 mime 映射兜底。
    // 不信任用户传的完整 key（方案 §4.3-3）——客户端只给名字，key 永远服务端拼
    const nameExt = /\.[a-z0-9]{1,10}$/i.exec(input.originalName)?.[0]?.toLocaleLowerCase();
    const ext = nameExt && MIME_EXT[input.mimeType] ? nameExt : (MIME_EXT[input.mimeType] ?? '');

    const row = await this.prisma.$transaction(async (tx) => {
      // tenantId 不在 data 里——扩展会在运行时自动注入（与 resources.service 同款写法）；
      // 类型上用 Omit + 断言 Unchecked 输入：既满足编译器，又提醒后来者「别手动传租户字段」
      const data = {
        purpose: input.purpose,
        uploadedBy: userId,
        objectKey: `pending/${Date.now()}`,
        originalName: input.originalName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        ...(input.purpose === 'attachment' ? { resourceId: input.resourceId } : {}),
      } satisfies Omit<Prisma.FileUncheckedCreateInput, 'tenantId'>;
      const created = await tx.file.create({
        data: data as Prisma.FileUncheckedCreateInput,
        select: { id: true },
      });
      const objectKey = `t/${tenantContext.getStore()?.tenantId}/${created.id}${ext}`;
      const updated = await tx.file.update({
        where: { id: created.id },
        data: { objectKey },
        select: { id: true, objectKey: true },
      });
      return updated;
    });

    const uploadUrl = await this.storage.presignPut(row.objectKey, PRESIGN_TTL_SECONDS);
    return { fileId: row.id, objectKey: row.objectKey, uploadUrl };
  }

  /**
   * confirm：HEAD 核对 → 置 ready（AC-05）。
   * 重复 confirm 幂等：已 ready 直接返回元数据，不再 HEAD（避免对象已被清理后误报）。
   */
  async confirm(fileId: string): Promise<FileMeta> {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, deletedAt: null },
    });
    if (!row) throw fileNotFound();

    if (row.status === 'ready') return toMeta(row);

    const head = await this.headOrThrow(row.objectKey);

    if (!head)
      throw new BadRequestException({
        code: ERROR_CODES.FILE_NOT_UPLOAD,
        message: '上传未完成，请重试',
      });
    if (head.sizeBytes !== row.sizeBytes) {
      // presign 声明的大小与实传不一致：按「未上传成功」处理，引导重新 presign
      this.logger.warn(
        `confirm 大小不一致 fileId=${fileId} 声明=${row.sizeBytes} 实际上传=${head.sizeBytes}`,
      );
      throw new BadRequestException({
        code: ERROR_CODES.FILE_NOT_UPLOAD,
        message: '上传未完成， 请重试',
      });
    }
    const url = `/api/v1/files/${row.id}/download`; // 站内下载相对路径
    const updated = await this.prisma.file.update({
      where: { id: row.id },
      data: { status: 'ready', url, sizeBytes: head.sizeBytes },
    });
    return toMeta(updated);
  }

  /**
   * download 数据（AC-06）。返回两种形态由 controller 决定 HTTP 细节：
   * redirect = COS 预签名 GET；local = api 流式返回。
   */
  async download(
    fileId: string,
  ): Promise<
    | { kind: 'redirect'; url: string; mimeType: string; originalName: string }
    | { kind: 'local'; objectKey: string; mimeType: string; originalName: string }
  > {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, status: 'ready', deletedAt: null },
    });
    if (!row) throw fileNotFound();
    if (this.storage.mode === 'cos') {
      // 对象已被云侧清掉（如配额到期）→ 与「文件不存在」同语义 404
      const head = await this.headOrThrow(row.objectKey);
      if (!head) throw fileNotFound();
      return {
        kind: 'redirect',
        url: await this.storage.presignGet(row.objectKey, PRESIGN_TTL_SECONDS),
        mimeType: row.mimeType,
        originalName: row.originalName,
      };
    }
    return {
      kind: 'local',
      objectKey: row.objectKey,
      mimeType: row.mimeType,
      originalName: row.originalName,
    };
  }

  /**
   * 下载票据（前端两步下载的第一步）。COS 模式给预签名 GET 地址、前端直接 fetch，
   * 不再走 302——Chrome 跟随跨域重定向时会剥掉 Origin 头，COS 按 Origin 回显 ACAO，
   * 无 Origin 即不回 CORS 头，响应必被浏览器拦截。直连是普通跨域请求（自带 Origin），
   * 与上传直传同构。本地模式仍走流式端点（api 自带 CORS，无此问题）。
   */
  async getDownloadUrl(fileId: string): Promise<{ kind: 'cos' | 'local'; url: string }> {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, status: 'ready', deletedAt: null },
    });
    if (!row) throw fileNotFound();
    if (this.storage.mode === 'cos') {
      // 对象已被云侧清掉（如配额到期）→ 与「文件不存在」同语义 404
      const head = await this.headOrThrow(row.objectKey);
      if (!head) throw fileNotFound();
      return {
        kind: 'cos',
        url: await this.storage.presignGet(row.objectKey, PRESIGN_TTL_SECONDS),
      };
    }
    // 相对路径由前端拼到 API_BASE 上，经鉴权实例取流
    return { kind: 'local', url: `/files/${fileId}/download` };
  }

  /** 删除（AC-08）：先删对象（失败仅告警）再删行——与方案 §4.3-5 同序。controller 已限 owner/admin */
  async remove(fileId: string): Promise<void> {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, deletedAt: null },
    });
    if (!row) throw fileNotFound();
    try {
      await this.storage.deleteObject(row.objectKey);
    } catch (error) {
      this.logger.error(`对象删除失败 fileId=${fileId} key=${row.objectKey}`, error as Error);
    }
    await this.prisma.file.delete({ where: { id: row.id } });
  }

  /** confirm 内部：HEAD 的异常（凭据错 / 网络错）收敛为 502，不透出云厂商细节（AC-13） */
  private async headOrThrow(objectKey: string): Promise<{ sizeBytes: number } | null> {
    try {
      return await this.storage.headObject(objectKey);
    } catch (err) {
      this.logger.error(`存储操作失败 key=${objectKey}`, err as Error);
      throw new BadRequestException({
        code: ERROR_CODES.STORAGE_NOT_CONFIGURED,
        message: '存储服务暂不可用',
      });
    }
  }
  /** 扩展名：优先 originalName 的合法后缀（且 mime 能映射），否则按 mime 兜底——同 presign 规则 */
  private resolveExt(originalName: string, mimeType: string): string {
    const nameExt = /\.[a-z0-9]{1,10}$/i.exec(originalName)?.[0].toLocaleLowerCase();
    return nameExt && MIME_EXT[mimeType] ? nameExt : (MIME_EXT[mimeType] ?? '');
  }

  // ─────────────────────────────────────────────────────────
  // 分片上传四步（10 号方案二期 §5.2）。与单 PUT 的关系：
  // presign/localUpload 管「一次传完」，本组方法管「分而治之」，互不侵入。
  // ─────────────────────────────────────────────────────────
  /**
   * init（分片第 1 步）：建「分片会话」。与 presign 的分工：
   * presign 管「一次传完」的单 PUT，init 管「分而治之」——两者最终都落 pending 行。
   *
   * 流程：资源归属校验（同 presign AC-04，跨租户/软删资源与不存在同一 404）
   *   → 事务建分片会话行（chunkSize/totalParts 非 null 即分片行，status 不加枚举）
   *   → 回执片参数。
   *
   * 片大小/片数由服务端裁定（前端传什么都不影响）：防止恶意片号与超大单片；
   * totalParts = ceil(sizeBytes / chunkSize)，complete 收齐校验与清理扫描都靠它。
   */
  async initMultipart(input: MultipartInitInput, userId: string): Promise<MultipartInitResult> {
    const resource = await this.prisma.resource.findFirst({
      where: { id: input.resourceId, deletedAt: null },
      select: { id: true },
    });
    if (!resource) {
      throw new NotFoundException({
        code: ERROR_CODES.RESOURCE_NOT_FOUND,
        message: '资源不存在',
      });
    }
    // 分片 init 同为写前入口：不拦则超大文件可借分片链路绕过配额（与 presign 同口径）
    await this.entitlements.assertStorageQuota(requireTenantId(), input.sizeBytes);

    const chunkSize = MULTIPART_THRESHOLD; // 片大小服务端裁定，前端不自定
    const totalParts = Math.ceil(input.sizeBytes / chunkSize);
    const ext = this.resolveExt(input.originalName, input.mimeType);

    // 与 presign 同款两段式事务：objectKey 需要 fileId 参与拼接，先 create（占位）
    // 再 update 补真实 key，同一事务保证失败不残留脏行
    const row = await this.prisma.$transaction(async (tx) => {
      const data = {
        purpose: input.purpose,
        uploadedBy: userId,
        objectKey: `pending/${Date.now()}`,
        originalName: input.originalName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        resourceId: input.resourceId,
        chunkSize,
        totalParts,
      } satisfies Omit<Prisma.FileUncheckedCreateInput, 'tenantId'>;
      const created = await tx.file.create({
        data: data as Prisma.FileUncheckedCreateInput,
        select: { id: true },
      });
      const objectKey = `t/${tenantContext.getStore()?.tenantId}/${created.id}${ext}`;
      const updated = await tx.file.update({
        where: { id: created.id },
        data: { objectKey },
        select: { id: true },
      });
      return updated;
    });
    return { fileId: row.id, chunkSize, totalParts };
  }

  /**
   * 收片（分片第 2 步）：PUT /multipart/:fileId/chunks/:partNumber 的落点。
   * 09 坑 2「防任意路径写入」的分片翻版——三重校验顺序固定，任一不过直接拒收：
   *
   *   ① 会话校验：行不存在 / 已 ready / 非分片行统一 404 MULTIPART_NOT_FOUND，
   *      不区分具体原因（不泄露会话状态）；租户隔离由 Prisma 扩展自动注入
   *   ② 片号校验：partNumber ∈ [1, totalParts]，越界同 404
   *   ③ 片大小校验：body.length ≤ chunkSize，超限 422（调用方切片错误的信号）。
   *      与 express.raw 的 413 语义分开：raw 层拦「请求体超中间件上限」，
   *      这里拦「业务上超过单片上限」
   *
   * 全部通过 → writePart 落临时目录（同片号覆盖写 = 幂等）。
   */
  async uploadChunk(fileId: string, partNumber: number, body: Buffer): Promise<void> {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, deletedAt: null },
    });
    // 行不存在 / 已 ready / 非分片行，统一同语义 404，不泄露会话状态
    if (!row || row.status !== 'pending' || row.chunkSize == null) throw multipartNotFound();
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > (row.totalParts ?? 0)) {
      throw multipartNotFound();
    }
    // 末片允许小于 chunkSize，但任何片不允许超过——超限是调用方切片错误的信号
    if (body.length > row.chunkSize) {
      throw new HttpException(
        {
          code: ERROR_CODES.VALIDATION_FAILED,
          message: `分片大小超限，最大 ${row.chunkSize} B`,
        },
        400,
      );
    }
    await writePart(fileId, partNumber, body);
  }

  /**
   * 断点续传：GET /multipart/:fileId/parts 的落点。纯只读，不落 DB。
   * 会话校验与 uploadChunk 同口径——行不存在 / 已ready / 非分片行 统一404
   * 不泄漏会话状态； uploadedParts 以 .data/chunks/{fileId}/ 目录实存为准
   */
  async getMultipartParts(fileId: string): Promise<MultipartPartsResult> {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, deletedAt: null },
    });
    if (!row) throw multipartNotFound();
    if (row.status !== 'pending' || row.chunkSize == null) throw multipartNotFound();
    const { partNumbers } = await listParts(fileId);
    return {
      chunkSize: row.chunkSize,
      totalParts: row.totalParts!,
      uploadedParts: partNumbers,
      sizeBytes: row.sizeBytes,
    };
  }

  /**
   * 合并（分片第 3 步）：前端报「全部片已到」后的收口动作。
   *
   * 核对走「目录实存」而非 HEAD——分片会话在合并前根本没有完整对象可查，
   * 与单 PUT 的 confirm（HEAD 核对）是本质差异。顺序：
   *
   *   ① 幂等：已 ready 直接回元数据（complete 重放不产生第二次合并）
   *   ② 会话/片数校验：非 pending 分片行或 totalParts 不符 → 404（无效会话）
   *   ③ 收齐校验：实存片号覆盖 [1, totalParts] 且累计字节 = sizeBytes；
   *      不符 → 400 MULTIPART_INCOMPLETE，会话与目录保留，补传后可重试
   *   ④ 流式合并：sequentialPartStream 按片序拼接 → putStream
   *      （local 写盘 / COS PutObject），全程不整文件进内存
   *   ⑤ 落定：删临时目录 → ready + url（与 confirm 同格式）→ 回 FileMeta
   */
  async completeMultipart(fileId: string, totalParts: number): Promise<FileMeta> {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, deletedAt: null },
    });
    if (!row) throw multipartNotFound();
    // 幂等：已 ready 直接返回元数据
    if (row.status === 'ready') return toMeta(row);
    if (row.status !== 'pending' || row.chunkSize == null) throw multipartNotFound();

    // 片数不符按无效会话处理
    if (totalParts !== row.totalParts) throw multipartNotFound();

    // ③ 收齐校验：expected = [1..totalParts] 全部实存 + 实存总字节与声明一致。
    // 总字节是比「片数齐」更强的约束——能抓住「片内容被截断」类异常
    const session = await listParts(fileId);
    const expected = Array.from({ length: row.totalParts! }, (_, i) => i + 1);
    const collected = expected.every(
      (n) => session.partNumbers.includes(n) && session.totalBytes === row.sizeBytes,
    );

    if (!collected) {
      throw new BadRequestException({
        code: ERROR_CODES.MULTIPART_INCOMPLETE,
        message: '分片未全部上传，请补传缺失分片后重试',
      });
    }
    // ④ 流式合并：session.paths 已按片号升序。顺序拼接不可乱——乱序合并出的
    // 对象字节错位且无法事后察觉（demo 材料要求随机字节正是为了暴露这一点）
    let stream: Readable;
    try {
      stream = sequentialPartStream(session.paths);
      await this.storage.putStream(row.objectKey, stream, row.sizeBytes);
    } catch (err) {
      this.logger.error(`分片合并失败 fileId=${fileId} key=${row.objectKey}`, err as Error);
      throw new BadRequestException({
        code: ERROR_CODES.STORAGE_NOT_CONFIGURED,
        message: '存储服务暂不可用',
      });
    }

    // ⑤ 合并成功才清理临时区（失败保留，供重试）。合并不包 $transaction：
    // putStream 是外部 IO，塞进事务会把 DB 连接占死（手册坑清单）
    await removeSession(fileId);
    const url = `/api/v1/files/${row.id}/download`; // 站内下载相对路径
    const updated = await this.prisma.file.update({
      where: { id: row.id },
      data: { status: 'ready', url },
    });
    return toMeta(updated);
  }

  /**
   * abort（分片第 4 步）：丢弃会话——前端失败/取消的收尾，语义上是「反向 init」。
   * 先删本地临时目录再删行：行是会话的唯一登记，删行后即使目录清理失败，
   * 残留目录也归清理任务兜底；顺序反了会短暂出现「有行无目录」的空会话。
   * 幂等：重复 abort 第二次命中「会话不存在」404。
   */
  async abortMultipart(fileId: string): Promise<void> {
    const row = await this.prisma.file.findFirst({
      where: { id: fileId, deletedAt: null },
    });
    if (!row || row.status !== 'pending' || row.chunkSize == null) throw multipartNotFound();
    await removeSession(fileId);
    await this.prisma.file.delete({ where: { id: row.id } });
  }

  /**
   * 本地上传端点（AC-13 配套，单 PUT 的收片落点）：只认 pending 行登记过的
   * objectKey——query 里的 key 必须与 DB 行精确匹配，伪造 key / 路径穿越在这里
   * 被拒（LocalStorage.resolve 还有二次防御）。COS 模式下端点整体 404：
   * COS 模式的上传走预签名直传，文件不经过 api。
   */
  async localUpload(objectKey: string, body: Buffer): Promise<void> {
    if (this.storage.mode !== 'local') {
      throw new NotFoundException({ code: ERROR_CODES.FILE_NOT_FOUND, message: 'Not Found' });
    }
    const row = await this.prisma.file.findFirst({ where: { objectKey, status: 'pending' } });
    if (!row) throw fileNotFound();
    const storage = this.storage as import('../../common/storage/local.storage.ts').LocalStorage;
    await storage.write(objectKey, body);
  }
}

export function toMeta(row: {
  id: string;
  url: string | null;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
}): FileMeta {
  return {
    id: row.id,
    url: row.url,
    originalName: row.originalName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

function fileNotFound(): NotFoundException {
  return new NotFoundException({ code: ERROR_CODES.FILE_NOT_FOUND, message: '文件不存在' });
}

function multipartNotFound(): NotFoundException {
  return new NotFoundException({
    code: ERROR_CODES.MULTIPART_NOT_FOUND,
    message: '分片会话不存在',
  });
}
