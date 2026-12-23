import { billingApi } from '@/shared/api/billing';
import { PLANS, type SubscriptionView } from '@saas/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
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
import { errorText } from '@/shared/api/errorText';
import { useBillingInvalidate } from './use-billing-invalidate';
import { useState } from 'react';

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
        message={`续费失败，已进入宽限期（剩 ${view.graceDeadline ? daysLeft(view.graceDeadline) : 0} 天）`}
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
      invalidate();
      if (result.outcome === 'paid') {
        message.success(`订阅成功，账单号 ${result.invoiceNo ?? ''}`);
      } else {
        // 支付失败不抛错：active→past_due 走宽限期，其余状态不变（AC-05/08）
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
          <Typography.Paragraph type="secondary" style={{ marginTop: 12, marginBottom: 0 }}>
            模拟支付，不产生真实扣款。本次支付生成唯一幂等键，重复提交不会重复扣费。
          </Typography.Paragraph>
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
    </div>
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
