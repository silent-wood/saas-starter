import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, Logger } from '@nestjs/common';
import { StorageAdapter } from './storage.service.ts';
import { Readable } from 'node:stream';

@Injectable()
export class CosStorage extends StorageAdapter {
  readonly mode = 'cos' as const;
  private readonly logger = new Logger(CosStorage.name);
  private readonly client: S3Client;
  private readonly canonicalBase: string;

  constructor(
    private readonly config: {
      endpoint: string;
      bucket: string;
      secretId: string;
      secretKey: string;
    },
  ) {
    super();
    const region = new URL(config.endpoint).hostname.split('.')[1];
    this.client = new S3Client({
      region,
      endpoint: config.endpoint,
      credentials: {
        accessKeyId: config.secretId,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: false,
    });
    // 规范地址仅用于日志排查，不出现在任何响应里（方案 v1.1 §4.3-2）。
    // COS 只认虚拟主机风格域名（路径风格会 403 PathStyleDomainForbidden），故为 bucket.endpoint 形态
    this.canonicalBase = `${config.bucket}.${config.endpoint.replace(/^https?:\/\//, '')}`;
  }

  async presignPut(objectKey: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: objectKey,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async presignGet(objectKey: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: objectKey,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async headObject(objectKey: string): Promise<{ sizeBytes: number } | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: objectKey }),
      );
      return { sizeBytes: res.ContentLength ?? 0 };
    } catch (err) {
      // HeadObject 对不存在对象抛 404（SDK 包装为 NoSuchKey / 'NotFound'），
      // 其余异常上抛 → FilesService 转 502 STORAGE_NOT_CONFIGURED
      if (err instanceof NoSuchKey || (err as { name?: string }).name === 'NotFound') return null;
      throw err;
    }
  }

  async deleteObject(objectKey: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: objectKey }));
    this.logger.debug(`对象已删除 ${this.canonicalBase}/${objectKey}`);
  }

  async readFile(): Promise<Buffer> {
    // COS 模式下载走 302 直连，api 不读内容（US-04：不占 api 带宽）
    throw new Error('readFile 仅本地存储模式可用');
  }

  async putStream(objectKey: string, body: Readable, contentLength: number): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: objectKey,
        Body: body,
        ContentLength: contentLength,
      }),
    );
    this.logger.debug(`对象已上传 ${this.canonicalBase}/${objectKey} ${contentLength}B`);
  }
}
