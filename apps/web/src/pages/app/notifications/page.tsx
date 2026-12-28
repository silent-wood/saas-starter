/**
 * 通知中心页（12 方案 §3）：分页列表 + 单条已读 + 全部已读。
 * 点标题 = 未读则标记已读 + 跳 linkUrl；进页面不自动已读（D-9）。
 *
 * 筛选（「通知」列除外，全部可筛）：
 * - 类别 / 状态：valueEnum select，字段名与后端 query 参数同名
 * - 时间：dateRange 隐藏列 + search.transform 输出整天边界的 from/to（audit-log 同款）
 */
import { ProTable } from '@ant-design/pro-components';
import type { ActionType, ProColumns } from '@ant-design/pro-components';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { App, Button, Space, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useMemo, useRef } from 'react';
import { useNavigate } from 'react-router';
import type { NotificationItem } from '@saas/shared';
import { errorText } from '@/shared/api/errorText';
import { notificationsApi } from '@/shared/api/notifications';

import { COLOR } from '@/theme/tokens';
import {
  NOTIFICATION_CATEGORY_COLOR,
  NOTIFICATION_CATEGORY_LABEL,
} from '@/constants/notifications';

/** 状态列下拉：清空（undefined）= 全部，对应后端 status 默认 'all' */
const STATUS_VALUE_ENUM = { unread: { text: '未读' }, read: { text: '已读' } };

export default function NotificationsPage() {
  const actionRef = useRef<ActionType>(null);
  const navigate = useNavigate();
  const { message } = App.useApp();
  const queryClient = useQueryClient();

  const refresh = () => {
    actionRef.current?.reload();
    void queryClient.invalidateQueries({ queryKey: ['notification-unread'] });
    void queryClient.invalidateQueries({ queryKey: ['notifications'] });
  };

  const markRead = useMutation({
    mutationFn: notificationsApi.markRead,
    onSuccess: refresh,
    onError: (err) => message.error(errorText(err)),
  });

  const markAllRead = useMutation({
    mutationFn: notificationsApi.markAllRead,
    onSuccess: () => {
      refresh();
      message.success('已全部标记为已读');
    },
    onError: (err) => message.error(errorText(err)),
  });

  const openItem = (item: NotificationItem) => {
    if (!item.readAt) markRead.mutate(item.id);
    if (item.linkUrl) navigate(item.linkUrl);
  };

  // 类别下拉数据源：直接由 label 常量表派生，不与表格 render 的 Tag 文案各写一份
  const categoryValueEnum = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(NOTIFICATION_CATEGORY_LABEL).map(([key, label]) => [key, { text: label }]),
      ),
    [],
  );

  const columns: ProColumns<NotificationItem>[] = [
    {
      title: '通知',
      dataIndex: 'title',
      search: false,
      ellipsis: true,
      render: (_, item) => {
        const unread = item.readAt === null;
        return (
          <Space>
            {unread && (
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: COLOR.danger }}
              />
            )}
            <Typography.Text
              strong={unread}
              style={{ cursor: item.linkUrl ? 'pointer' : 'default' }}
              onClick={() => openItem(item)}
            >
              {item.title}
            </Typography.Text>
          </Space>
        );
      },
    },
    {
      title: '类别',
      dataIndex: 'category',
      valueType: 'select',
      valueEnum: categoryValueEnum,
      width: 90,
      render: (_, item) => (
        <Tag color={NOTIFICATION_CATEGORY_COLOR[item.category]}>
          {NOTIFICATION_CATEGORY_LABEL[item.category]}
        </Tag>
      ),
    },
    {
      // 只出现在搜索区：dateRange 的 transform 输出 from/to 给后端
      title: '时间范围',
      dataIndex: 'createdAtRange',
      valueType: 'dateRange',
      hideInTable: true,
      search: {
        transform: (value) => {
          // 清空 / 重置后 value 可能是 undefined 或 [null, null]，直接取值会白屏
          if (!Array.isArray(value) || !value[0] || !value[1]) return {};
          return {
            from: dayjs(value[0]).startOf('day').toISOString(),
            to: dayjs(value[1]).endOf('day').toISOString(),
          };
        },
      },
    },
    {
      title: '时间',
      dataIndex: 'createdAt',
      hideInSearch: true,
      width: 150,
      render: (_, item) => (
        <Typography.Text type="secondary">
          {dayjs(item.createdAt).format('YYYY-MM-DD HH:mm')}
        </Typography.Text>
      ),
    },
    {
      title: '状态',
      // dataIndex 用 status：搜索提交的字段名直接等于后端参数名，省一个 transform
      dataIndex: 'status',
      valueType: 'select',
      valueEnum: STATUS_VALUE_ENUM,
      width: 80,
      render: (_, item) => (item.readAt ? <Tag>已读</Tag> : <Tag color="processing">未读</Tag>),
    },
  ];

  return (
    <ProTable<NotificationItem>
      headerTitle="通知中心"
      rowKey="id"
      columns={columns}
      actionRef={actionRef}
      /**
       * 3 个筛选项 + 操作按钮刚好占满一行，默认折叠会把「状态」藏进「展开」里，
       * 用户要两次点击才能用到最后一个筛选；直接平铺展示
       */
      search={{ defaultCollapsed: false }}
      options={false}
      cardBordered
      pagination={{ defaultPageSize: 20, showSizeChanger: false }}
      request={async (params) => {
        try {
          const result = await notificationsApi.list({
            page: params.current ?? 1,
            pageSize: params.pageSize ?? 20,
            /**
             * 全部用展开 + truthy 判断，不显式赋 undefined：axios 会丢 undefined 的键
             * （后端收不到 = 不限），但空串会被传过去，`from=''` 会被 z.iso.datetime 判 422。
             * 这里挡掉空串，等于替用户把「清空筛选」翻译成「不传这个条件」。
             */
            ...(params.category ? { category: params.category } : {}),
            ...(params.status ? { status: params.status } : {}),
            ...(params.from ? { from: params.from } : {}),
            ...(params.to ? { to: params.to } : {}),
          });
          return { data: result.items, total: result.total, success: true };
        } catch (err) {
          message.error(errorText(err));
          // 失败时返回空数据而不是保留上一次结果：避免把接口错误读成数据结论（audit-log 同款）
          return { data: [], total: 0, success: false };
        }
      }}
      toolBarRender={() => [
        <Button key="read-all" loading={markAllRead.isPending} onClick={() => markAllRead.mutate()}>
          全部已读
        </Button>,
      ]}
    />
  );
}
