import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.ts';
import { QueueModule } from '../../common/queue/queue.module.ts';
import { MailModule } from '../../common/mail/mail.module.ts';
import { BillingService } from './billing.service.ts';
import { BillingNotifyService } from './billing-notify.service.ts';
import { BillingController } from './billing.controller.ts';
import { EntitlementsService } from './entitlements.service.ts';
import { MockPaymentGateway, PAYMENT_GATEWAY } from './mock.gateway.ts';
import { SubscriptionService } from './subscription.service.ts';
import { ReconcileService } from './reconcile.service.ts';
import { LossDetectorService } from './loss-detector.service.ts';
import { BillingScanService } from './billing-scan.service.ts';
import { BillingScanProcessor } from './billing-scan.processor.ts';

@Module({
  controllers: [BillingController],
  imports: [NotificationsModule, QueueModule, MailModule],
  providers: [
    EntitlementsService,
    SubscriptionService,
    BillingNotifyService,
    // Mock 网关实体 + 策略接口绑定：业务层 @Inject(PAYMENT_GATEWAY) 注入接口 token，
    // 未来换真实渠道时只需换 useExisting 指向的实现类，业务层零改动
    MockPaymentGateway,
    { provide: PAYMENT_GATEWAY, useExisting: MockPaymentGateway },
    BillingService,
    ReconcileService,
    LossDetectorService,
    BillingScanService,
    BillingScanProcessor,
  ],
  exports: [
    EntitlementsService,
    SubscriptionService,
    BillingNotifyService,
    BillingService,
    ReconcileService,
    LossDetectorService,
    BillingScanService,
    MockPaymentGateway,
  ],
})
export class BillingModule {}
