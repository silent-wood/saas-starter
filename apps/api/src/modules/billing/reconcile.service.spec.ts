/**
 * reconcile.service 单测（20 步骤 9 改②）：queryBill 化后的四类差异判定。
 * gateway mock 注入 PAYMENT_GATEWAY token——channel 侧数据不再来自本地库，
 * 与本地 txn / invoice 两个集合独立构造，正好覆盖「本地有 txn 无 invoice
 * 不再误报 channel_only」的语义修订（步骤 6 坑）。
 */
import { describe, expect, it, vi } from 'vitest';
import { ReconcileService } from './reconcile.service.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import type { PaymentGateway } from './payment-gateway.ts';

const DAY = new Date('2026-12-25T10:00:00.000Z');

interface BillRow {
  txnNo: string;
  type: 'charge' | 'refund';
  status: 'success' | 'failed';
  amountCents: number;
  tenantId: string;
  refIdemKey: string;
  gmtCreate: Date;
}

interface LocalTxnRow {
  txnNo: string;
  tenantId: string;
  type: 'charge' | 'refund';
  status: 'success' | 'processing' | 'failed';
  amountCents: number;
  refIdemKey: string;
  createdAt: Date;
}

interface InvoiceRow {
  id: string;
  invoiceNo: string;
  tenantId: string;
  gatewayTxnNo: string | null;
  status: 'processing' | 'paid' | 'refunded' | 'void' | 'failed';
  amountCents: number;
  createdAt: Date;
}

const bill = (txnNo: string, over: Partial<BillRow> = {}): BillRow => ({
  txnNo,
  type: 'charge',
  status: 'success',
  amountCents: 2900,
  tenantId: 't1',
  refIdemKey: `k-${txnNo}`,
  gmtCreate: DAY,
  ...over,
});

const localTxn = (txnNo: string, over: Partial<LocalTxnRow> = {}): LocalTxnRow => ({
  txnNo,
  tenantId: 't1',
  type: 'charge',
  status: 'success',
  amountCents: 2900,
  refIdemKey: `k-${txnNo}`,
  createdAt: DAY,
  ...over,
});

const invoice = (gatewayTxnNo: string | null, over: Partial<InvoiceRow> = {}): InvoiceRow => ({
  id: `inv-${gatewayTxnNo ?? 'x'}`,
  invoiceNo: `INV-20261225-${gatewayTxnNo ?? 'x'}`,
  tenantId: 't1',
  gatewayTxnNo,
  status: 'paid',
  amountCents: 2900,
  createdAt: DAY,
  ...over,
});

/** 装配：三个数据源 + reconcileDiff 的 findFirst/create 记录调用 */
function build(opts: {
  bills: BillRow[];
  localTxns?: LocalTxnRow[];
  invoices?: InvoiceRow[];
  existingDiff?: { id: string } | null;
}) {
  const created: unknown[] = [];
  const prisma = {
    gatewayTransaction: { findMany: vi.fn().mockResolvedValue(opts.localTxns ?? []) },
    invoice: { findMany: vi.fn().mockResolvedValue(opts.invoices ?? []) },
    reconcileDiff: {
      findFirst: vi.fn().mockResolvedValue(opts.existingDiff ?? null),
      create: vi.fn().mockImplementation(({ data }) => {
        created.push(data);
        return { id: 'new-diff' };
      }),
    },
  };
  const gateway = { queryBill: vi.fn().mockResolvedValue(opts.bills) };
  const service = new ReconcileService(
    prisma as unknown as ExtendedPrismaClient,
    gateway as unknown as PaymentGateway,
  );
  return { service, created, gateway };
}

describe('reconcile run（queryBill 化，20 步骤 6/9）', () => {
  it('system_only：invoice(paid) 引用的渠道流水在账单中不存在', async () => {
    const { service, created } = await build({
      bills: [], // 渠道账单整体为空 → 发票声称的 TXN-GHOST 必为单边
      invoices: [invoice('TXN-GHOST')],
    });
    const r = await service.run(DAY);
    expect(r.created).toBe(1);
    expect(created[0]).toMatchObject({
      diffType: 'system_only',
      gatewayTxnNo: 'TXN-GHOST',
      invoiceId: 'inv-TXN-GHOST',
    });
  });

  it('amount_mismatch：渠道金额 vs 发票金额，detail 双方各记一笔', async () => {
    const { service, created } = await build({
      bills: [bill('TXN-1', { amountCents: 2900 })],
      localTxns: [localTxn('TXN-1')],
      invoices: [invoice('TXN-1', { amountCents: 2990 })],
    });
    const r = await service.run(DAY);
    expect(r.created).toBe(1);
    expect(created[0]).toMatchObject({
      diffType: 'amount_mismatch',
      gatewayTxnNo: 'TXN-1',
      detail: { channel: 2900, system: 2990 },
    });
  });

  it('status_mismatch：渠道已成功、本地 txn 未确认（processing 卡住）', async () => {
    const { service, created } = await build({
      bills: [bill('TXN-1')],
      localTxns: [localTxn('TXN-1', { status: 'processing' })],
      invoices: [invoice('TXN-1')],
    });
    const r = await service.run(DAY);
    expect(r.created).toBe(1);
    expect(created[0]).toMatchObject({
      diffType: 'status_mismatch',
      gatewayTxnNo: 'TXN-1',
      detail: { channel: 'success', system: 'paid' },
    });
  });

  it('channel_only：渠道有账单、本地 txn 与 invoice 全无 → tenantId 记 unknown', async () => {
    const { service, created } = await build({
      bills: [bill('TXN-ONLY-CHANNEL')],
      localTxns: [],
      invoices: [],
    });
    const r = await service.run(DAY);
    expect(r.created).toBe(1);
    expect(created[0]).toMatchObject({
      diffType: 'channel_only',
      gatewayTxnNo: 'TXN-ONLY-CHANNEL',
      invoiceId: null,
      detail: { tenantId: 'unknown', amountCents: 2900 },
    });
  });

  it('语义修订（步骤 6 坑）：渠道有账单且本地有 txn、仅 invoice 缺失 → 不再误报 channel_only', async () => {
    const { service, created } = await build({
      bills: [bill('TXN-2')],
      localTxns: [localTxn('TXN-2')],
      invoices: [], // 发票缺失——发票管道异常，不属渠道单边账
    });
    const r = await service.run(DAY);
    expect(r.created).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('refund 流水不参与比对（账单侧与本地侧都跳过）', async () => {
    const { service, created } = await build({
      bills: [bill('TXN-R', { type: 'refund' })],
      localTxns: [localTxn('TXN-R', { type: 'refund' })],
      invoices: [],
    });
    expect((await service.run(DAY)).created).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('金额与状态全一致 → 零差异', async () => {
    const { service, created } = await build({
      bills: [bill('TXN-1')],
      localTxns: [localTxn('TXN-1')],
      invoices: [invoice('TXN-1')],
    });
    expect((await service.run(DAY)).created).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('幂等：同日同类型同键已存在 → 跳过落库（findFirst 命中）', async () => {
    const { service, created } = await build({
      bills: [bill('TXN-1')],
      invoices: [invoice('TXN-GHOST')],
      existingDiff: { id: 'dup-1' },
    });
    const r = await service.run(DAY);
    expect(r.created).toBe(0);
    expect(created).toHaveLength(0);
  });
});
