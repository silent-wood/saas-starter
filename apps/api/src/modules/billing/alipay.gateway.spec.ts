/**
 * alipay gateway 单测（20 步骤 9 坑3）：通知验签不依赖真实沙箱。
 * generateKeyPairSync 造一对 RSA 密钥——私钥扮演「支付宝侧签名」，
 * 公钥当 ALIPAY_PUBLIC_KEY 注入网关，验签算法与渠道线上完全一致：
 * 排序 k=v& 拼串（含 sign_type、raw 不 decode）→ RSA-SHA256 → base64。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { AlipayPaymengGateway } from './alipay.gateway.ts';
import { GatewayVerifyError } from './payment-gateway.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';

const APP_ID = '2021000122650399';
let gateway: AlipayPaymengGateway;
let alipayPriv: string;

/** 支付宝通知签名（与 alipay-sdk notifyRSACheck 的验签串构造严格对称） */
function signParams(params: Record<string, string>): string {
  const content = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  const signer = createSign('RSA-SHA256');
  signer.update(content, 'utf8');
  return signer.sign(alipayPriv, 'base64');
}

function notifyParams(over: Record<string, string> = {}): Record<string, string> {
  const params: Record<string, string> = {
    app_id: APP_ID,
    sign_type: 'RSA2',
    out_trade_no: 'ALI-DIAG-1',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '29.00',
    ...over,
  };
  params.sign = signParams(params);
  return params;
}

beforeAll(() => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  alipayPriv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const alipayPub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  process.env.ALIPAY_APP_ID = APP_ID;
  process.env.ALIPAY_PRIVATE_KEY = alipayPriv;
  process.env.ALIPAY_PUBLIC_KEY = alipayPub;
  process.env.ALIPAY_GATEWAY = 'https://openapi-sandbox.dl.alipaydev.com/gateway.do';
  process.env.ALIPAY_KEY_TYPE = 'PKCS8';
  // 本套件只测 handleNotify 验签（纯算法），不触库——prisma 传空 stub
  gateway = new AlipayPaymengGateway({} as unknown as ExtendedPrismaClient);
});

describe('alipay gateway handleNotify 验签（20 AC-04）', () => {
  it('合法签名 + TRADE_SUCCESS → paid，金额元→分换算', async () => {
    const r = await gateway.handleNotify({}, notifyParams());
    expect(r).toEqual({ outTradeNo: 'ALI-DIAG-1', tradeStatus: 'paid', amountCents: 2900 });
  });

  it('缺 sign → GatewayVerifyError（验签不过）', async () => {
    await expect(gateway.handleNotify({}, { app_id: APP_ID })).rejects.toBeInstanceOf(
      GatewayVerifyError,
    );
  });

  it('篡改金额（签名仍为原串）→ GatewayVerifyError', async () => {
    const tampered = notifyParams();
    tampered.total_amount = '0.01';
    await expect(gateway.handleNotify({}, tampered)).rejects.toBeInstanceOf(GatewayVerifyError);
  });

  it('app_id 不匹配（防跨应用重放；签名本身合法）→ GatewayVerifyError', async () => {
    const foreign = notifyParams({ app_id: '2021000000000000' });
    await expect(gateway.handleNotify({}, foreign)).rejects.toThrow('app_id 不匹配');
  });

  it('trade_status 非终态（WAIT_BUYER_PAY）→ null，controller 应答 success 忽略', async () => {
    const r = await gateway.handleNotify({}, notifyParams({ trade_status: 'WAIT_BUYER_PAY' }));
    expect(r).toBeNull();
  });

  it('TRADE_CLOSED → closed（关单语义）', async () => {
    const r = await gateway.handleNotify({}, notifyParams({ trade_status: 'TRADE_CLOSED' }));
    expect(r?.tradeStatus).toBe('closed');
  });
});
