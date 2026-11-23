import { Module } from '@nestjs/common';
import { STORAGE, StorageAdapter } from './storage.service.ts';
import { ConfigService } from '@nestjs/config';
import { CosStorage } from './cos.storage.ts';
import { LocalStorage } from './local.storage.ts';

@Module({
  providers: [
    {
      provide: STORAGE,
      inject: [ConfigService],
      useFactory: (config: ConfigService): StorageAdapter => {
        const endpoint = config.get<string | null>('storage.endpoint');
        const bucket = config.get<string | null>('storage.bucket');
        const secretId = config.get<string | null>('storage.secretId');
        const secretKey = config.get<string | null>('storage.secretKey');
        if (endpoint && bucket && secretId && secretKey) {
          return new CosStorage({ endpoint, bucket, secretId, secretKey });
        }
        return new LocalStorage();
      },
    },
  ],
})
export class StorageModule {}
