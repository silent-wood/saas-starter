import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import { STORAGE, StorageAdapter } from '../../common/storage/storage.service.ts';
import { ERROR_CODES, FileMeta, FilePresignInput } from '@saas/shared';
import { type ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import type { Prisma } from '../../generated/prisma/client.ts';
import { tenantContext } from '../../prisma/tenant.extension.ts';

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
  /** 本地上传端点（AC-13 配套）：只认 pending 行的 objectKey，防任意路径写入 */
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
