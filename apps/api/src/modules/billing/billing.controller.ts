import { Body, Controller, Get, Post, Query, Req } from '@nestjs/common';
import {
  AUDIT_ACTIONS,
  cancelSchema,
  invoiceListQuerySchema,
  refundSchema,
  subscribeSchema,
  type CancelInput,
  type InvoiceListQuery,
  type RefundInput,
  type SubscribeInput,
} from '@saas/shared';
import type { AuthenticatedRequest } from '../../common/types/authenticated-request.ts';
import { Audit } from '../../common/decorators/audit.decorator.ts';
import { Roles } from '../../common/decorators/roles.decorator.ts';
import { BillingService } from './billing.service.ts';
import { SubscriptionService } from './subscription.service.ts';

@Controller('billing')
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly subscriptions: SubscriptionService,
  ) {}

  /** AC-01 订阅页视图：全员可读（D-3，member 只读），默认放行不标 @Roles */
  @Get('subscription')
  getSubscription() {
    return this.subscriptions.getView();
  }

  /** AC-02 发起试用（每租户限一次，TRIAL_USED 兜底） */
  @Post('trial')
  @Roles('admin', 'owner')
  @Audit(AUDIT_ACTIONS.SUBSCRIPTION_TRIAL, { objectType: 'subscription' })
  startTrial(@Req() req: AuthenticatedRequest) {
    return this.subscriptions.startTrial(req.user.sub);
  }

  /** AC-03/04/05 订阅 / 续费（支付失败 active → past_due） */
  @Post('subscribe')
  @Roles('admin', 'owner')
  @Audit(AUDIT_ACTIONS.SUBSCRIPTION_SUBSCRIBE, { objectType: 'subscription' })
  subscribe(
    @Req() req: AuthenticatedRequest,
    @Body({ schema: subscribeSchema }) body: SubscribeInput,
  ) {
    return this.billing.subscribe(body.planCode, req.user.sub, body.idempotencyKey);
  }

  /** AC-09/10 取消：期末 / 立即（资金敏感，仅 owner，D-3） */
  @Post('cancel')
  @Roles('owner')
  @Audit(AUDIT_ACTIONS.SUBSCRIPTION_CANCEL, { objectType: 'subscription' })
  cancel(@Req() req: AuthenticatedRequest, @Body({ schema: cancelSchema }) body: CancelInput) {
    return this.subscriptions.cancel(body.mode, body.reason, req.userRole);
  }

  /** AC-11/12 退款：仅 owner + 二次确认（confirm: z.literal(true)） */
  @Post('refund')
  @Roles('owner')
  @Audit(AUDIT_ACTIONS.SUBSCRIPTION_REFUND, { objectType: 'invoice', objectIdParam: 'invoiceId' })
  refund(@Req() req: AuthenticatedRequest, @Body({ schema: refundSchema }) body: RefundInput) {
    return this.billing.refund(body.invoiceId, req.user.sub);
  }

  /** AC-13 账单历史 */
  @Get('invoices')
  listInvoices(@Query({ schema: invoiceListQuerySchema }) query: InvoiceListQuery) {
    return this.billing.listInvoices(query.page, query.pageSize);
  }

  /** D-7 全维度用量看板 */
  @Get('usage')
  getUsage() {
    return this.billing.getUsage();
  }
}
