import {
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  AUDIT_ACTIONS,
  cancelSchema,
  ERROR_CODES,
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
import { Public } from '../../common/decorators/public.decorator.ts';
import { Roles } from '../../common/decorators/roles.decorator.ts';
import { BillingService } from './billing.service.ts';
import { SubscriptionService } from './subscription.service.ts';
import { requireTenantId } from '../../prisma/tenant.extension.ts';
import { SkipTenant } from '../../common/decorators/skip-tenant.decorator.ts';
import type { Response } from 'express';
import { GatewayVerifyError, PAYMENT_GATEWAY, type PaymentGateway } from './payment-gateway.ts';

@Controller('billing')
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly subscriptions: SubscriptionService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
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

  /** 20 AC-12：查单轮询（前端 2s），租户隔离靠 txnNo→invoice.tenantId 比对 */
  @Get('orders/:txnNo')
  async getOrderStatus(@Param('txnNo') txnNo: string) {
    const tenantId = requireTenantId();
    const invoice = await this.billing.findInvoiceByTxnNo(txnNo);
    if (!invoice || invoice.tenantId !== tenantId) {
      throw new NotFoundException({
        code: ERROR_CODES.BILLING_ORDER_NOT_FOUND,
        message: '订单不存在',
      });
    }
    return { status: invoice.status, payUrl: undefined };
  }
  /**
   * 支付宝异步通知（20 AC-04~07）。@SkipTenant：渠道无租户上下文，靠 out_trade_no 反查；
   * 绝不能标 @Roles（SkipTenant 下 RBAC 恒 403，既有踩坑）。先验签后业务、先落库后应答。
   */
  @Post('notify/alipay')
  @Public() // 渠道服务器回调无登录态，JWT 全局守卫必须豁免（验签即认证）
  @SkipTenant()
  async alipayNotify(
    @Req() req: AuthenticatedRequest & { body: Record<string, string> },
    @Res() res: Response,
  ) {
    let outcome: 'success' | 'fail';
    try {
      const notify = await this.gateway.handleNotify(
        req.headers as Record<string, string>,
        req.body,
      );
      outcome = notify ? await this.billing.confirmPayment(notify) : 'success';
    } catch (err) {
      if (err instanceof GatewayVerifyError) {
        res.status(400).type('text/plain').send('fail');
        return;
      }
      throw err;
    }
    res.type('text/plain').send(outcome);
  }
}
