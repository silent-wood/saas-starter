import { Module } from '@nestjs/common';
import { FilesController } from './files.controller.ts';
import { FilesService } from './files.service.ts';
import { StorageModule } from '../../common/storage/storage.module.ts';

@Module({
  // StorageModule 显式 import（不做 @Global 的纪律），STORAGE 令牌由此注入
  imports: [StorageModule],
  controllers: [FilesController],
  providers: [FilesService],
  exports: [FilesService],
})
export class FilesModule {}
