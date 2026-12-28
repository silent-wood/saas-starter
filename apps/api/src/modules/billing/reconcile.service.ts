/**
 * 日终对账（18 后端篇 §3.2）：gateway_transactions vs invoices 按 gateway_txn_no
 * 关联，四类差异写 reconcile_diffs(pending)。同日同键已存在的差异行不重复写
 * （比对按日期窗口，重复 run 幂等）。差异的「pending>24h 告警」由 LossDetector 消费。
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { Prisma } from '../../generated/prisma/client.ts';
import type { DiffType } from '../../generated/prisma/enums.ts';
import { PAYMENT_GATEWAY, type PaymentGateway } from './payment-gateway.ts';

interface DiffCandidate {
  diffType: DiffType;
  gatewayTxnNo: string | null;
  invoiceId: string | null;
  detail: Record<string, unknown>;
}

@Injectable()
export class ReconcileService {
  private readonly logger = new Logger(ReconcileService.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  /** 对账目标日（默认当天，dev/tick 演练可传模拟时钟的日期） */
  async run(date = new Date()): Promise<{ created: number }> {
    const day = date.toISOString().slice(0, 10);
    const dayStart = new Date(`${day}T00:00:00.000Z`);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);

    const [channelBills, localTxns, invoices] = await Promise.all([
      this.gateway.queryBill(date),
      this.prisma.gatewayTransaction.findMany({
        where: { createdAt: { gte: dayStart, lt: dayEnd } },
      }),
      this.prisma.invoice.findMany({
        where: { createdAt: { gte: dayStart, lt: dayEnd } },
      }),
    ]);

    // 渠道流水按 txnNo 建索引；账单按 gatewayTxnNo 关联
    const billByNo = new Map(channelBills.map((b) => [b.txnNo, b]));
    const localByNo = new Map(localTxns.map((t) => [t.txnNo, t]));
    const candidates: DiffCandidate[] = [];

    // ① system_only：invoice(paid) 声称的渠道流水不存在
    // ② amount_mismatch / status_mismatch：流水存在但金额或结果不一致
    for (const inv of invoices) {
      const bill = inv.gatewayTxnNo ? billByNo.get(inv.gatewayTxnNo) : undefined;
      const localTxn = inv.gatewayTxnNo ? localByNo.get(inv.gatewayTxnNo) : undefined;
      if (inv.status === 'paid' && !bill) {
        candidates.push({
          diffType: 'system_only',
          gatewayTxnNo: inv.gatewayTxnNo,
          invoiceId: inv.id,
          detail: { invoiceNo: inv.invoiceNo, amountCents: inv.amountCents },
        });
        continue;
      }
      if (bill && bill.amountCents !== inv.amountCents) {
        candidates.push({
          diffType: 'amount_mismatch',
          gatewayTxnNo: bill.txnNo,
          invoiceId: inv.id,
          detail: { channel: bill.amountCents, system: inv.amountCents },
        });
      } else if (bill && inv.status === 'paid' && localTxn && localTxn.status !== 'success') {
        candidates.push({
          diffType: 'status_mismatch',
          gatewayTxnNo: bill.txnNo,
          invoiceId: inv.id,
          detail: { channel: bill.status, system: inv.status },
        });
      }
    }

    // ③ channel_only：渠道有、本地全无（20 步骤 6 语义修订——本地有 txn 而 invoice
    // 缺失属发票管道异常，不再误报为渠道单边账；退款的 refund 流水不参与）
    const invoiceTxnNos = new Set(invoices.map((i) => i.gatewayTxnNo));
    for (const bill of channelBills) {
      if (
        bill.type === 'charge' &&
        bill.status === 'success' &&
        !invoiceTxnNos.has(bill.txnNo) &&
        !localByNo.has(bill.txnNo)
      ) {
        candidates.push({
          diffType: 'channel_only',
          gatewayTxnNo: bill.txnNo,
          invoiceId: null,
          detail: {
            tenantId: localByNo.get(bill.txnNo)?.tenantId ?? 'unknown',
            amountCents: bill.amountCents,
            refIdemKey: localByNo.get(bill.txnNo)?.refIdemKey,
          },
        });
      }
    }

    // 幂等落库：同日 + 同类型 + 同 txnNo/invoice 已存在则跳过
    let created = 0;
    for (const c of candidates) {
      const dup = await this.prisma.reconcileDiff.findFirst({
        where: {
          reconcileDate: dayStart,
          diffType: c.diffType,
          gatewayTxnNo: c.gatewayTxnNo,
          invoiceId: c.invoiceId,
        },
        select: { id: true },
      });
      if (dup) continue;
      await this.prisma.reconcileDiff.create({
        data: {
          reconcileDate: dayStart,
          diffType: c.diffType,
          gatewayTxnNo: c.gatewayTxnNo,
          invoiceId: c.invoiceId,
          // Record<string, unknown> 与 Prisma JsonValue 无隐式索引签名兼容，显式桥接
          detail: c.detail as unknown as Prisma.InputJsonValue,
        },
      });
      created += 1;
    }
    if (created > 0) this.logger.warn(`对账完成 day=${day} 新增差异 ${created} 条`);
    return { created };
  }
}
