import { errorText } from '@/shared/api/errorText';
import { billingApi } from '@/shared/api/billing';
import { PLANS, type InvoiceView } from '@saas/shared';
import { useMutation } from '@tanstack/react-query';
import type { ActionType, ProColumns } from '@ant-design/pro-components';
import { ProTable } from '@ant-design/pro-components';
import { App, Descriptions, Drawer, Input, Modal, Space, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useRef, useState } from 'react';
import { INVOICE_STATUS_META, formatCents } from './billing-view';
import { useBillingInvalidate } from './use-billing-invalidate';

/** 退款二次确认：手动输入「确认」二字解锁按钮（AC-11 双保险；断言用正则不按字面匹配） */
function RefundModal({
  invoice,
  onClose,
  onRefunded,
}: {
  invoice: InvoiceView;
  onClose: () => void;
  onRefunded: () => void;
}) {
  const { message } = App.useApp();
  const invalidate = useBillingInvalidate();
  const [text, setText] = useState('');
  const refund = useMutation({
    mutationFn: () => billingApi.refund(invoice.id),
    onSuccess: (r) => {
      invalidate();
      // 账单列表是 ProTable request 驱动、不在 React Query 管辖，invalidate 刷不到它——
      // 必须显式 reload，否则列表状态滞留 paid 直到手动点刷新
      onRefunded();
      message.success(`退款成功（流水号 ${r.refundTxnNo}），订阅已降级为 Free`);
      onClose();
    },
    onError: (err) => message.error(errorText(err)),
  });
  return (
    <Modal
      title="全额退款"
      open
      onCancel={onClose}
      confirmLoading={refund.isPending}
      okText="确认退款"
      okButtonProps={{ danger: true, disabled: text !== '确认' }}
      onOk={() => refund.mutate()}
    >
      <Space direction="vertical" className="w-full">
        <Typography.Paragraph type="danger" style={{ marginBottom: 0 }}>
          账单 {invoice.invoiceNo}（{formatCents(invoice.amountCents)}）将全额退款，订阅即刻降级
          Free，此操作不可恢复。
        </Typography.Paragraph>
        <Input
          placeholder="请输入「确认」以解锁退款按钮"
          value={text}
          onChange={(e) => setText(e.target.value.trim())}
        />
      </Space>
    </Modal>
  );
}

/** 账单中心（AC-13）：ProTable 账单历史 + 模拟发票 Drawer + 仅 paid 可退（owner） */
export function InvoiceCenter({ canRefund }: { canRefund: boolean }) {
  const { message } = App.useApp();
  const tableRef = useRef<ActionType>(undefined);
  const [detail, setDetail] = useState<InvoiceView | null>(null);
  const [refundTarget, setRefundTarget] = useState<InvoiceView | null>(null);

  const columns: ProColumns<InvoiceView>[] = [
    {
      title: '账单号',
      dataIndex: 'invoiceNo',
      width: 190,
      render: (_, r) => (
        <Typography.Text copyable={{ text: r.invoiceNo }}>{r.invoiceNo}</Typography.Text>
      ),
    },
    {
      title: '套餐',
      dataIndex: 'planCode',
      width: 80,
      render: (_, r) => PLANS[r.planCode as 'free' | 'pro']?.name ?? r.planCode,
    },
    {
      title: '计费周期',
      dataIndex: 'periodStart',
      hideInSearch: true,
      width: 210,
      render: (_, r) =>
        `${dayjs(r.periodStart).format('YYYY-MM-DD')} ~ ${dayjs(r.periodEnd).format('YYYY-MM-DD')}`,
    },
    {
      title: '金额',
      dataIndex: 'amountCents',
      width: 100,
      align: 'right',
      render: (_, r) => formatCents(r.amountCents),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 100,
      render: (_, r) => {
        const meta = INVOICE_STATUS_META[r.status];
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    // {
    //   title: '幂等键',
    //   dataIndex: 'idemKey',
    //   hideInSearch: true,
    //   width: 240,
    //   ellipsis: true,
    //   render: (_, r) => (
    //     <Typography.Text copyable={{ text: r.idemKey }} className="text-xs">
    //       {r.idemKey}
    //     </Typography.Text>
    //   ),
    // },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      hideInSearch: true,
      width: 160,
      render: (_, r) => dayjs(r.createdAt).format('YYYY-MM-DD HH:mm'),
    },
    {
      title: '操作',
      valueType: 'option',
      width: 110,
      fixed: 'right',
      render: (_, r) => [
        <Typography.Link key="detail" onClick={() => setDetail(r)}>
          详情
        </Typography.Link>,
        // 退款入口仅对 paid 账单暴露（refunded/void/failed 不可退，后端 REFUND_NOT_ALLOWED 兜底）
        ...(canRefund && r.status === 'paid'
          ? [
              <Typography.Link key="refund" onClick={() => setRefundTarget(r)}>
                退款
              </Typography.Link>,
            ]
          : []),
      ],
    },
  ];

  return (
    <>
      <ProTable<InvoiceView>
        headerTitle="账单历史"
        rowKey="id"
        actionRef={tableRef}
        columns={columns}
        cardBordered
        search={false}
        options={{ density: false, setting: false, reload: true }}
        pagination={{ defaultPageSize: 10, showSizeChanger: true, pageSizeOptions: [10, 20, 50] }}
        request={async (params) => {
          try {
            const res = await billingApi.listInvoices(params.current ?? 1, params.pageSize ?? 10);
            return { data: res.items, total: res.total, success: true };
          } catch (err) {
            message.error(errorText(err));
            // 失败返回空数据而不是保留旧结果：避免把接口错误读成数据结论（与审计页同口径）
            return { data: [], total: 0, success: false };
          }
        }}
      />
      <Drawer title="模拟发票" size={480} open={detail !== null} onClose={() => setDetail(null)}>
        {detail && (
          <Descriptions
            column={1}
            size="small"
            bordered
            items={[
              { key: 'invoiceNo', label: '账单号', children: detail.invoiceNo },
              {
                key: 'planCode',
                label: '套餐',
                children: PLANS[detail.planCode as 'free' | 'pro']?.name ?? detail.planCode,
              },
              {
                key: 'period',
                label: '计费周期',
                children: `${dayjs(detail.periodStart).format('YYYY-MM-DD')} ~ ${dayjs(detail.periodEnd).format('YYYY-MM-DD')}`,
              },
              { key: 'amount', label: '金额', children: formatCents(detail.amountCents) },
              {
                key: 'status',
                label: '状态',
                children: (
                  <Tag color={INVOICE_STATUS_META[detail.status].color}>
                    {INVOICE_STATUS_META[detail.status].label}
                  </Tag>
                ),
              },
              // {
              //   key: 'idemKey',
              //   label: '幂等键',
              //   children: <Typography.Text copyable>{detail.idemKey}</Typography.Text>,
              // },
              {
                key: 'createdAt',
                label: '创建时间',
                children: dayjs(detail.createdAt).format('YYYY-MM-DD HH:mm:ss'),
              },
            ]}
          />
        )}
        <Typography.Paragraph type="secondary" style={{ marginTop: 16 }}>
          本发票为模拟环境演示用途，不具法律效力。
        </Typography.Paragraph>
      </Drawer>
      {/* 条件渲染保证每次打开都是全新 Modal：输入的「确认」与退款 mutation 状态不残留 */}
      {refundTarget && (
        <RefundModal
          invoice={refundTarget}
          onClose={() => setRefundTarget(null)}
          onRefunded={() => tableRef.current?.reload()}
        />
      )}
    </>
  );
}
