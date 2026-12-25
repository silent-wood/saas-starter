import { Logger, Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.ts';
import { QueueModule } from '../../common/queue/queue.module.ts';
import { MailModule } from '../../common/mail/mail.module.ts';
import { EventsModule } from '../events/events.module.ts';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { BillingService } from './billing.service.ts';
import { BillingNotifyService } from './billing-notify.service.ts';
import { BillingController } from './billing.controller.ts';
import { EntitlementsService } from './entitlements.service.ts';
import { MockPaymentGateway } from './mock.gateway.ts';
import { PAYMENT_GATEWAY } from './payment-gateway.ts';
import { SubscriptionService } from './subscription.service.ts';
import { ReconcileService } from './reconcile.service.ts';
import { LossDetectorService } from './loss-detector.service.ts';
import { BillingScanService } from './billing-scan.service.ts';
import { BillingScanProcessor } from './billing-scan.processor.ts';
import { AlipayPaymengGateway } from './alipay.gateway.ts';

@Module({
  controllers: [BillingController],
  imports: [NotificationsModule, QueueModule, MailModule, EventsModule],
  providers: [
    EntitlementsService,
    SubscriptionService,
    BillingNotifyService,
    // Mock 网关实体 + 策略接口绑定：业务层 @Inject(PAYMENT_GATEWAY) 注入接口 token，
    // 未来换真实渠道时只需换 useExisting 指向的实现类，业务层零改动
    MockPaymentGateway,
    {
      provide: PAYMENT_GATEWAY,
      useFactory: (mock: MockPaymentGateway, prisma: ExtendedPrismaClient) => {
        if (process.env.GATEWAY_PROVIDER !== 'alipay') return mock;
        try {
          // alipay 网关需要落 gateway_transactions 流水（writeTxn），构造器带 PRISMA
          return new AlipayPaymengGateway(prisma);
        } catch (err) {
          Logger.warn(`ALIPAY_* 配置缺失，回落 mock 网关：${String(err)}`, 'BillingModule');
          return mock;
        }
      },
      inject: [MockPaymentGateway, PRISMA],
    },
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
    // token 一并导出：dev 端点（DevModule）注入 PAYMENT_GATEWAY 做失败注入演练；
    // 步骤 7 换工厂绑定后消费方零改动
    PAYMENT_GATEWAY,
  ],
})
export class BillingModule {}
