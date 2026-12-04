import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { FilesService } from './files.service.ts';
import { Throttle } from '@nestjs/throttler';
import {
  FileMeta,
  filePresignSchema,
  type FilePresignInput,
  type FilePresignResult,
} from '@saas/shared';
import type { Response } from 'express';
import { type AuthenticatedRequest } from '../../common/types/authenticated-request.ts';
import { Roles } from '../../common/decorators/roles.decorator.ts';
import type { LocalStorage } from '../../common/storage/local.storage.ts';
import { STORAGE, type StorageAdapter } from '../../common/storage/storage.service.ts';

@Controller('files')
export class FilesController {
  constructor(
    private readonly files: FilesService,
    @Inject(STORAGE) private readonly storage: StorageAdapter,
  ) {}

  @Post('presign')
  // presign 是唯一写前入口，单独收紧到 20 次/分钟
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  presign(
    @Body({ schema: filePresignSchema }) body: FilePresignInput,
    @Req() req: AuthenticatedRequest,
  ): Promise<FilePresignResult> {
    return this.files.presign(body, req.user.sub);
  }

  @Post(':id/confirm')
  confirm(@Param('id') id: string): Promise<FileMeta> {
    return this.files.confirm(id);
  }

  @Get(':id/download')
  async download(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const f = await this.files.download(id);
    res.setHeader('Content-Type', f.mimeType);
    if (f.kind === 'redirect') {
      // ⚠️ 前端已改走 :id/download-url 两步直连（302 在 Chrome 跨域重定向时会剥 Origin
      // 导致 CORS 失败）。此分支仅为兼容保留，勿在前端新增调用。
      res.redirect(f.url);
      return;
    }
    const local = this.storage as LocalStorage;
    const { stream, size } = await local.stream(f.objectKey);
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Content-Length', String(size));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(f.originalName)}`,
    );
    stream.pipe(res);
  }

  /**
   * 下载两步走的第一步：发下载票据。COS 模式返回预签名地址让前端直连（302 在 Chrome
   * 上会因跨域重定向剥 Origin 导致 CORS 失败，见 service.getDownloadUrl 注释）；
   * 本地模式返回流式端点相对路径。走信封，前端 request() 解包。
   */
  @Get(':id/download-url')
  getDownloadUrl(@Param('id') id: string): Promise<{ kind: 'cos' | 'local'; url: string }> {
    return this.files.getDownloadUrl(id);
  }

  @Delete(':id')
  @Roles('owner', 'admin')
  remove(@Param('id') id: string): Promise<void> {
    return this.files.remove(id);
  }

  @Put('local-upload')
  // ⚠️ 声明顺序必须在 ':id' 相关路由之前（Express 按注册顺序匹配，
  // 若放 ':id/confirm' 之后，'local-upload' 会被当 :id 吞掉）
  async localUpload(
    @Query('key') key: string,
    @Req() req: AuthenticatedRequest,
    @Body() body: Buffer,
    @Res() res: Response,
  ): Promise<void> {
    await this.files.localUpload(key, body);
    res.status(200).end();
  }
}
