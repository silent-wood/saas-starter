import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.ts';
import { BillingService } from './billing.service.ts';
import { BillingNotifyService } from './billing-notify.service.ts';
import { BillingController } from './billing.controller.ts';
import { EntitlementsService } from './entitlements.service.ts';
import { MockPaymentGateway, PAYMENT_GATEWAY } from './mock.gateway.ts';
import { SubscriptionService } from './subscription.service.ts';

@Module({
  controllers: [BillingController],
  imports: [NotificationsModule],
  providers: [
    EntitlementsService,
    SubscriptionService,
    BillingNotifyService,
    // Mock 网关实体 + 策略接口绑定：业务层 @Inject(PAYMENT_GATEWAY) 注入接口 token，
    // 未来换真实渠道时只需换 useExisting 指向的实现类，业务层零改动
    MockPaymentGateway,
    { provide: PAYMENT_GATEWAY, useExisting: MockPaymentGateway },
    BillingService,
  ],
  exports: [EntitlementsService, SubscriptionService, BillingNotifyService, BillingService],
})
export class BillingModule {}
