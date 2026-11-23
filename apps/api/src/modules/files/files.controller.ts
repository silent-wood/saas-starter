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
      res.redirect(f.url); // 浏览器直连 COS，api 不代理流量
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
