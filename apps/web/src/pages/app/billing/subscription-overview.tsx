import { billingApi } from '@/shared/api/billing';
import { connectEvents } from '@/shared/api/events';
import { PLANS, type SubscriptionView } from '@saas/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App,
  Button,
  Card,
  Descriptions,
  Input,
  Modal,
  Progress,
  Radio,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { daysLeft, formatBytes, formatCents, usagePercent } from './billing-view';
import dayjs from 'dayjs';
import { QRCodeSVG } from 'qrcode.react';
import { errorText } from '@/shared/api/errorText';
import { useBillingInvalidate } from './use-billing-invalidate';
import { useEffect, useState } from 'react';

interface OverviewProps {
  canSubscribe: boolean;
  canCancel: boolean;
}

interface PlanCardsProps extends OverviewProps {
  view: SubscriptionView;
}

/** 状态区常驻 Alert（D-7：提示不弹窗打断）。返回 null 表示该状态无专属提示 */
function StatusBanner({
  view,
  canSubscribe,
  onRenew,
}: {
  view: SubscriptionView;
  canSubscribe: boolean;
  onRenew: () => void;
}) {
  if (view.status === 'past_due') {
    return (
      <Alert
        type="warning"
        showIcon
        title={`续费失败，已进入宽限期（剩 ${view.graceDeadline ? daysLeft(view.graceDeadline) : 0} 天）`}
        description="宽限期内权益保留，期满将自动降级为 Free。可立即补缴恢复生效。"
        action={
          canSubscribe ? (
            <Button size="small" onClick={onRenew}>
              立即补缴
            </Button>
          ) : undefined
        }
      />
    );
  }
  if (view.status === 'trialing' && view.trialEndsAt) {
    return (
      <Alert
        type="info"
        showIcon
        message={`Pro 试用中，剩余 ${daysLeft(view.trialEndsAt)} 天`}
        description={`试用机会每租户仅一次，到期未订阅将自动回到 Free。到期时间：${dayjs(view.trialEndsAt).format('YYYY-MM-DD HH:mm')}`}
      />
    );
  }
  if (view.status === 'canceled' && view.cancelMode === 'period_end' && view.currentPeriodEnd) {
    return (
      <Alert
        type="warning"
        showIcon
        message="订阅已取消（期末生效）"
        description={`权益保留至 ${dayjs(view.currentPeriodEnd).format('YYYY-MM-DD HH:mm')}，到期后自动降级为 Free；到期前可重新订阅。`}
      />
    );
  }
  return null;
}

function PlanCards({ canSubscribe, canCancel, view }: PlanCardsProps) {
  const { message, modal } = App.useApp();
  const invalidate = useBillingInvalidate();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [payOrder, setPayOrder] = useState<{ txnNo: string; payUrl?: string } | null>(null);
  const trial = useMutation({
    mutationFn: billingApi.startTrial,
    onSuccess: () => {
      invalidate();
      message.success('Pro 试用已开始，14 天权益即时生效');
    },
    onError: (err) => message.error(errorText(err)),
  });

  const subscribe = useMutation({
    mutationFn: billingApi.subscribe,
    onSuccess: (result) => {
      if (result.outcome === 'paid') {
        invalidate();
        message.success(`订阅成功，账单号 ${result.invoiceNo ?? ''}`);
      } else if (result.outcome === 'processing') {
        // 已下单待回调确认：弹等待窗轮询查单（20 AC-12）。不 invalidate——
        // 订阅状态没变，刷了也白刷还闪 UI
        setPayOrder({ txnNo: result.txnNo!, payUrl: result.payUrl });
      } else {
        // 支付失败不抛错：active→past_due 走宽限期，其余状态不变（AC-05/08）
        invalidate();
        message.warning('模拟支付失败：已生效订阅进入 3 天宽限期（权益保留），未生效订阅状态不变');
      }
    },
    onError: (err) => message.error(errorText(err)),
  });

  /** 订单摘要二次确认（模拟支付声明 + 幂等说明） */
  const openSubscribe = () => {
    const plan = PLANS.pro;
    // 幂等键随弹窗生成（一次支付意图一个值）：Modal onOk 失败不关弹窗，
    // 用户重试复用同一键 → 服务端回放首者快照不重复扣费；重新打开弹窗 = 新意图 = 新键
    const idempotencyKey = crypto.randomUUID();
    modal.confirm({
      title: '确认订阅 Pro',
      content: (
        <div className="mt-2">
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="套餐">{plan.name}</Descriptions.Item>
            <Descriptions.Item label="周期">30 天 / 月付</Descriptions.Item>
            <Descriptions.Item label="金额">{formatCents(plan.priceCents)}</Descriptions.Item>
          </Descriptions>
        </div>
      ),
      okText: '确认支付',
      onOk: () => subscribe.mutateAsync({ planCode: 'pro', idempotencyKey }).catch(() => undefined),
    });
  };

  /** Pro 卡片动作区：按状态机 + 权限渲染（权限矩阵见 18 前端篇 §3） */
  const proAction = () => {
    const status = view.status;
    if (status === 'active' && view.entitlements.planCode === 'pro') {
      return canCancel ? (
        <Button danger onClick={() => setCancelOpen(true)}>
          取消订阅
        </Button>
      ) : (
        <Typography.Text type="secondary">订阅生效中</Typography.Text>
      );
    }
    if (!canSubscribe) {
      return <Typography.Text type="secondary">联系管理员管理订阅</Typography.Text>;
    }
    if (status === 'none' && !view.trialUsed) {
      return (
        <Button type="primary" loading={trial.isPending} onClick={() => trial.mutate()}>
          开始 14 天免费试用
        </Button>
      );
    }
    if (status === 'none' && view.trialUsed) {
      return (
        <Tooltip title="试用机会已使用，可直接订阅 Pro">
          <Button disabled>试用机会已使用</Button>
        </Tooltip>
      );
    }
    return (
      <Button type="primary" loading={subscribe.isPending} onClick={openSubscribe}>
        {status === 'trialing'
          ? '订阅 Pro（转化）'
          : status === 'past_due'
            ? '立即补缴'
            : '立即订阅'}
      </Button>
    );
  };

  const cardFor = (code: 'free' | 'pro') => {
    const plan = PLANS[code];
    const isCurrent = view.entitlements.planCode === code;
    return (
      <Card
        key={code}
        className={isCurrent ? 'border-blue-500' : undefined}
        title={
          <Space>
            <span className="font-medium">{plan.name}</span>
            {isCurrent && <Tag color="blue">当前权益</Tag>}
          </Space>
        }
      >
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {formatCents(plan.priceCents)}
          {plan.priceCents > 0 && <span className="text-xs"> /月</span>}
        </Typography.Paragraph>
        <Descriptions column={1} size="small">
          <Descriptions.Item label="席位">{plan.seatLimit}</Descriptions.Item>
          <Descriptions.Item label="AI 问答">{plan.aiQuotaMonthly} 次/月</Descriptions.Item>
          <Descriptions.Item label="存储">
            {plan.storageLimitMb >= 1024
              ? `${plan.storageLimitMb / 1024} GB`
              : `${plan.storageLimitMb} MB`}
          </Descriptions.Item>
        </Descriptions>
        <div className="mt-4">{code === 'pro' ? proAction() : null}</div>
      </Card>
    );
  };
  return (
    <div className="flex flex-col gap-4">
      <StatusBanner view={view} canSubscribe={canSubscribe} onRenew={openSubscribe} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {cardFor('free')}
        {cardFor('pro')}
      </div>
      <UsageBoard />
      {cancelOpen && <CancelModal view={view} onClose={() => setCancelOpen(false)} />}
      {payOrder && (
        <PayWaitModal
          txnNo={payOrder.txnNo}
          payUrl={payOrder.payUrl}
          onClose={(paid) => {
            setPayOrder(null);
            if (paid) invalidate();
          }}
        />
      )}
    </div>
  );
}

/** 支付等待弹窗：二维码/链接 + 2s轮询， paid 即停并刷行 */
function PayWaitModal({
  txnNo,
  payUrl,
  onClose,
}: {
  txnNo: string;
  payUrl?: string;
  onClose: (paid: boolean) => void;
}) {
  const { message } = App.useApp();
  const invalidate = useBillingInvalidate();
  const queryClient = useQueryClient();

  // SSE 订阅（NotificationBell 同款模式）：终态帧到达即 invalidate 触发 refetch——
  // 信任但验证，不按 payload 直接改 UI，终态判定仍由 getOrderStatus 响应驱动
  useEffect(() => {
    return connectEvents({
      'billing.order.updated': (payload) => {
        const p = payload as { txnNo?: string };
        // 前缀匹配命中 ['billing-order', txnNo]（不含 tick 的固定 key）
        if (p?.txnNo === txnNo)
          void queryClient.invalidateQueries({ queryKey: ['billing-order', txnNo] });
      },
    });
  }, [txnNo, queryClient]);

  const { data, isError } = useQuery({
    // 固定 queryKey + refetchInterval 标准轮询（不再用 tick 换 key：避免缓存条目堆积，
    // 网络面板可清晰看到同一查询的周期性 refetch）
    queryKey: ['billing-order', txnNo],
    queryFn: () => billingApi.getOrderStatus(txnNo),
    // 10s 兜底轮询：主链路是 SSE 终态推送，轮询只覆盖丢帧（断线间隙/降级态）场景
    refetchInterval: 10_000,
    staleTime: 0,
  });

  useEffect(() => {
    if (data?.status === 'paid') {
      invalidate();
      message.success('支付成功，订阅已生效');
      onClose(true);
    }
    if (data?.status === 'void') {
      message.warning('订单已超时关闭，请重新发起订阅');
      onClose(false);
    }
    // message/invalidate 引用稳定；onClose 每渲染重建但终态只触发一次（modal 随 payOrder 置空即卸载）
  }, [data?.status, invalidate, message, onClose]);

  return (
    <Modal title="等待支付" open onCancel={() => onClose(false)} footer={null}>
      <Space direction="vertical" className="w-full items-center py-4">
        {payUrl ? (
          <>
            {/* qrcode.react 本地生成：不把支付链接泄露给第三方服务（原 qrserver 方案已替换） */}
            <div className="rounded border border-gray-200 bg-white p-2">
              <QRCodeSVG value={payUrl} size={176} marginSize={1} />
            </div>
            <Typography.Link href={payUrl} target="_blank">
              无法扫码？点此打开支付链接
            </Typography.Link>
            {/* 沙箱提示：真实支付宝扫沙箱码必提示「二维码已失效」，必须用沙箱钱包 */}
            {payUrl.includes('alipay') && (
              <Alert
                type="info"
                showIcon
                message="沙箱环境请用「支付宝沙箱版」App 扫码"
                description="沙箱订单仅在沙箱体系内有效，真实支付宝扫码会提示二维码失效。沙箱版 App 及买家账号在开放平台「沙箱」控制台获取（仅 Android）。"
              />
            )}
            <Typography.Text type="secondary" className="text-xs">
              支付完成后自动生效并刷新，无需手动操作
            </Typography.Text>
          </>
        ) : isError ? (
          <Typography.Text type="danger">订单查询异常，请关闭弹窗后重新发起</Typography.Text>
        ) : (
          <Spin tip="正在生成支付订单…" />
        )}
      </Space>
    </Modal>
  );
}

/** 取消订阅弹窗（仅 owner 可见，D-3；期末 / 立即两种模式 + 可选原因） */
function CancelModal({ view, onClose }: { view: SubscriptionView; onClose: () => void }) {
  const { message } = App.useApp();
  const invalidate = useBillingInvalidate();
  const [mode, setMode] = useState<'period_end' | 'immediate'>('period_end');
  const [reason, setReason] = useState('');
  const cancel = useMutation({
    mutationFn: billingApi.cancel,
    onSuccess: () => {
      invalidate();
      message.success(
        mode === 'immediate'
          ? '订阅已立即取消，权益已降级为 Free'
          : '取消已登记，权益保留至本期期末',
      );
      onClose();
    },
    onError: (err) => message.error(errorText(err)),
  });
  return (
    <Modal
      title="取消订阅"
      open
      onCancel={onClose}
      confirmLoading={cancel.isPending}
      okText={mode === 'immediate' ? '立即取消' : '期末取消'}
      okButtonProps={{ danger: mode === 'immediate' }}
      onOk={() => cancel.mutate({ mode, reason: reason.trim() || undefined })}
    >
      <Space direction="vertical" className="w-full">
        <Radio.Group value={mode} onChange={(e) => setMode(e.target.value)}>
          <Space direction="vertical">
            <Radio value="period_end">期末取消（权益保留至本期期末，到期自动降级）</Radio>
            <Radio value="immediate">立即取消（权益即刻降级 Free，数据保留）</Radio>
          </Space>
        </Radio.Group>
        <Input.TextArea
          placeholder="取消原因（可选，最长 200 字）"
          maxLength={200}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Space>
    </Modal>
  );
}

/** 用量看板（D-7）：席位 / 存储 / AI 三维度进度条，口径与后端 billingUsageSchema 注释一致 */
function UsageBoard() {
  const { data, isLoading } = useQuery({
    queryKey: ['billing-usage'],
    queryFn: billingApi.getUsage,
  });
  if (isLoading || !data) return <Spin className="block py-10 text-center" />;
  const rows = [
    {
      label: '席位（活跃成员 + 待接受邀请）',
      used: data.seats.used,
      limit: data.seats.limit,
      text: `${data.seats.used} / ${data.seats.limit}`,
    },
    {
      label: '存储',
      used: data.storageBytes.used,
      limit: data.storageBytes.limit,
      text: `${formatBytes(data.storageBytes.used)} / ${formatBytes(data.storageBytes.limit)}`,
    },
    {
      label: 'AI 问答（次/月）',
      used: data.aiCalls.used,
      limit: data.aiCalls.limit,
      text: `${data.aiCalls.used} / ${data.aiCalls.limit}`,
    },
  ];
  return (
    <Card title="用量看板" size="small">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {rows.map((r) => {
          const pct = usagePercent(r.used, r.limit);
          return (
            <div key={r.label}>
              <div className="mb-1 flex justify-between text-sm">
                <span>{r.label}</span>
                <span className="text-gray-500">{r.text}</span>
              </div>
              {/* 超用（理论不可达，防御性）：红条提示而非静默 */}
              <Progress
                percent={pct}
                showInfo={false}
                status={pct >= 100 ? 'exception' : 'normal'}
              />
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export function SubscriptionOverview({ canSubscribe, canCancel }: OverviewProps) {
  const { data: view, isLoading } = useQuery({
    queryKey: ['billing-subscription'],
    queryFn: billingApi.getSubscription,
  });

  // isLoading 期间不渲染： 保证PlanCards 里面的状态分支基于真实视图而非空值
  if (isLoading || !view) return <Spin className="block py-16 text-center" />;
  return <PlanCards view={view} canSubscribe={canSubscribe} canCancel={canCancel} />;
}
