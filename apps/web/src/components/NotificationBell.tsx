/**
 * 顶栏通知铃铛（12 方案 §3）：未读数 30s 轮询（D-6，SSE 留 M4 通道就绪后替换）；
 * Popover 展示最近 5 条——打开【不】自动已读（D-9），点单条才标记已读并跳转。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Popover, Spin, Typography } from 'antd';
import { BellOutlined } from '@ant-design/icons';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import dayjs from 'dayjs';
import type { NotificationItem } from '@saas/shared';
import { notificationsApi } from '@/shared/api/notifications';
import { COLOR } from '@/theme/tokens';
import { NOTIFICATION_CATEGORY_LABEL } from '@/constants/notifications';
import { connectEvents } from '@/shared/api/events';

function NotificationRow({ item, onClick }: { item: NotificationItem; onClick: () => void }) {
  const unread = item.readAt === null;
  return (
    <div
      onClick={onClick}
      className="flex cursor-pointer items-start gap-2 rounded-lg px-3 py-2"
      style={{ background: 'transparent' }}
    >
      {/* 未读红点：已读时占位透明，保持对齐 */}
      <span
        className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
        style={{ background: unread ? COLOR.danger : 'transparent' }}
      />
      <div className="min-w-0">
        <Typography.Text strong={unread} ellipsis style={{ display: 'block', maxWidth: 260 }}>
          {item.title}
        </Typography.Text>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {NOTIFICATION_CATEGORY_LABEL[item.category]} ·{' '}
          {dayjs(item.createdAt).format('MM-DD HH:mm')}
        </Typography.Text>
      </div>
    </div>
  );
}

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  // 未读数：30s 轮询，Badge count=0 时 antd 默认不渲染数字
  const { data: unread } = useQuery({
    queryKey: ['notification-unread'],
    queryFn: notificationsApi.unreadCount,
    refetchInterval: 30_000,
  });

  // 最近 5 条：打开时才拉（enabled + staleTime 0，不与未读数双路轮询）
  const { data: recent, isFetching } = useQuery({
    queryKey: ['notifications', 'recent'],
    queryFn: () => notificationsApi.list({ page: 1, pageSize: 5 }),
    enabled: open,
    staleTime: 0,
  });

  const markRead = useMutation({
    mutationFn: notificationsApi.markRead,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notification-unread'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });

  useEffect(() => {
    // SSE 订阅（19 AC-02）：事件回调只做 invalidateQueries，不手写 setState；
    // 组件卸载即断开（connectEvents 返回 cleanup）。既有 30s 轮询保留作兜底
    return connectEvents({
      notification: () => {
        queryClient.invalidateQueries({ queryKey: ['notification-unread'] });
        queryClient.invalidateQueries({ queryKey: ['notifications'] });
      },
    });
  }, [queryClient]);

  const openItem = (item: NotificationItem) => {
    if (!item.readAt) markRead.mutate(item.id);
    setOpen(false);
    if (item.linkUrl) navigate(item.linkUrl);
  };

  return (
    <Badge count={unread?.count ?? 0} overflowCount={99} color={COLOR.danger}>
      <Popover
        trigger="click"
        open={open}
        onOpenChange={setOpen}
        placement="bottomRight"
        arrow={false}
        styles={{
          root: {
            width: 320,
            padding: 4,
          },
        }}
        content={
          <div>
            {isFetching ? (
              <div className="py-6 text-center">
                <Spin />
              </div>
            ) : (recent?.items.length ?? 0) === 0 ? (
              <div className="py-8 text-center">
                <Typography.Text type="secondary">暂无通知</Typography.Text>
              </div>
            ) : (
              recent!.items.map((item) => (
                <NotificationRow key={item.id} item={item} onClick={() => openItem(item)} />
              ))
            )}
            <div className="mt-1 border-t pt-1 text-center">
              <Button
                type="link"
                size="small"
                onClick={() => {
                  setOpen(false);
                  navigate('/app/notifications');
                }}
              >
                查看全部
              </Button>
            </div>
          </div>
        }
      >
        {/* trigger="click" 由 Popover 接管开关，内层元素不自带 onClick（防双重切换） */}
        <span className="flex h-8 w-8 cursor-pointer items-center justify-center">
          <BellOutlined style={{ fontSize: 16, color: COLOR.ink2 }} />
        </span>
      </Popover>
    </Badge>
  );
}
