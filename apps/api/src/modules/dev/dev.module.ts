import { Module } from '@nestjs/common';
import { DevController } from './dev.controller.ts';
import { BillingModule } from '../billing/billing.module.ts';

@Module({
  imports: [BillingModule],
  controllers: [DevController],
})
export class DevModule {}
