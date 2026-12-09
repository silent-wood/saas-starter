import { Injectable } from '@nestjs/common';
import { Readable } from 'node:stream';

/**
 * 存储适配器接口（09 方案 §4.3-1）。COS 与本地磁盘各一个实现，
 * 调用方（FilesService / CleanupService）只面向本接口。
 *
 * objectKey 是唯一寻址参数：所有方法都假定 key 已经过 service 层校验，
 * 适配器不再做归属判断（key 前缀含 tenantId 只是组织习惯，不是权限边界）。
 */
@Injectable()
export abstract class StorageAdapter {
  /** 当前存储模式，仅用于启动日志与测试断言 */
  abstract readonly mode: 'cos' | 'local';
  /** 预签名 PUT（expiresInSeconds 秒内有效）。本地模式返回站内相对路径 */
  abstract presignPut(objectKey: string, expiresInSeconds: number): Promise<string>;
  /** 预签名 GET。本地模式抛错（本地走流式返回，不用预签名读） */
  abstract presignGet(objectKey: string, expiresInSeconds: number): Promise<string>;
  /** 对象存在 → 返回服务端核对的字节数；不存在 → null（区分 404 与异常由调用方决定语义） */
  abstract headObject(objectKey: string): Promise<{ sizeBytes: number } | null>;
  /** 删除对象。调用方负责吞掉失败（方案 §4.3-5：对象删除失败仅告警） */
  abstract deleteObject(objectKey: string): Promise<void>;
  /** 读取对象内容（本地模式 download 用；COS 模式不实现，恒抛错） */
  abstract readFile(objectKey: string): Promise<Buffer>;
  /** 流式写入完整对象（10 号方案 §5.3）。contentLength 由调用方传入（= sizeBytes），
   *  COS 传流时必须显式给长度；本地实现写完后按它核对，语义对齐 */
  abstract putStream(objectKey: string, body: Readable, contentLength: number): Promise<void>;
}

export const STORAGE = Symbol('STORAGE');
