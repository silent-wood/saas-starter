/**
 * 工作台（设计稿 S2 及其红线标注；M5 后端就绪后点亮占位区）
 *
 * 结构：页头（标题 + 欢迎语 / 右上唯一主按钮「新建资源」）→ 快捷操作行（按权限渲染）
 * → 用量统计卡（席位 / 存储 / AI 问答，≥90% 变色）→「最近资源」卡片（最近 3 条 + 查看全部）。
 * 红线：页头下距 16、区块间距 24、快捷按钮 h32 radius 6（antd 默认即 32/6）、
 * 空态 = 引导第一个操作、加载 = Skeleton、失败 = 卡片 Alert + 重试。
 *
 * 原设计稿统计卡/快捷按钮因「后端无接口」禁用占位——M5 交付 billingUsage / 账单 /
 * 邀请 / 上传后全部点亮；用量接口失败时统计区静默降级（不阻塞工作台其余区块）。
 */
import {
  FileTextOutlined,
  PlusOutlined,
  ReloadOutlined,
  TeamOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { Alert, Button, Card, Empty, List, Progress, Skeleton, Typography } from 'antd';
import { resourceCategoryLabel } from '@saas/shared';
import type { ResourceItem } from '@saas/shared';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { useNavigate } from 'react-router';
import { useAuthStore } from '@/stores/auth';
import { usePermission } from '@/hooks/usePermission';
import { billingApi } from '@/shared/api/billing';
import { resourceApi } from '@/shared/api/resource';
import { formatBytes, usagePercent } from './billing/billing-view';

/** 相对时间：与设计稿「2 小时前更新」口径一致，不引入 dayjs 插件 */
function relativeTime(iso: string): string {
  const diffMin = dayjs().diff(dayjs(iso), 'minute');
  if (diffMin < 1) return '刚刚更新';
  if (diffMin < 60) return `${diffMin} 分钟前更新`;
  if (diffMin < 60 * 24) return `${Math.floor(diffMin / 60)} 小时前更新`;
  if (diffMin < 60 * 24 * 30) return `${Math.floor(diffMin / (60 * 24))} 天前更新`;
  return `${dayjs(iso).format('YYYY-MM-DD')} 更新`;
}

/**
 * 用量统计卡（S7/S8）：席位 / 存储 / AI 问答三维度。
 * 数据与订阅页用量看板同源（billingApi.getUsage），口径一致；
 * ≥90% 红条预警。失败静默返回 null：工作台不因统计接口抖动整页报错。
 */
function UsageCards() {
  const { data, isLoading } = useQuery({
    queryKey: ['billing-usage'],
    queryFn: billingApi.getUsage,
  });
  if (isLoading) {
    return (
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {[1, 2, 3].map((i) => (
          <Card key={i} size="small">
            <Skeleton active paragraph={{ rows: 1 }} title={false} />
          </Card>
        ))}
      </div>
    );
  }
  if (!data) return null;
  const cards = [
    {
      title: '席位',
      used: data.seats.used,
      limit: data.seats.limit,
      text: `${data.seats.used} / ${data.seats.limit}`,
    },
    {
      title: '存储',
      used: data.storageBytes.used,
      limit: data.storageBytes.limit,
      text: `${formatBytes(data.storageBytes.used)} / ${formatBytes(data.storageBytes.limit)}`,
    },
    {
      title: 'AI 问答',
      used: data.aiCalls.used,
      limit: data.aiCalls.limit,
      text: `${data.aiCalls.used} / ${data.aiCalls.limit} 次/月`,
    },
  ];
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
      {cards.map((c) => {
        const pct = usagePercent(c.used, c.limit);
        return (
          <Card key={c.title} size="small">
            <div className="mb-1 flex items-center justify-between text-sm">
              <span>{c.title}</span>
              <span className="text-gray-500">{c.text}</span>
            </div>
            {/* 超用（理论不可达，防御性）：红条提示而非静默 */}
            <Progress percent={pct} showInfo={false} status={pct >= 90 ? 'exception' : 'normal'} />
          </Card>
        );
      })}
    </div>
  );
}

function Dashboard() {
  const navigate = useNavigate();
  const { can } = usePermission();
  const user = useAuthStore((s) => s.user);

  const canWrite = can('resource.write');
  const canInvite = can('member.invite');

  // 最近资源：项目标准取数模式（react-query），失败态交给 isError
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['resources', 'recent'],
    queryFn: () => resourceApi.list({ page: 1, pageSize: 3 }),
  });
  const recent: ResourceItem[] = data?.items ?? [];

  return (
    <div>
      {/* 页头（下距 16） */}
      <div className="mb-4 flex items-start justify-between">
        <div>
          <Typography.Title level={4} style={{ marginBottom: 4 }}>
            工作台
          </Typography.Title>
          <Typography.Text type="secondary">欢迎回来，{user?.name ?? '用户'}</Typography.Text>
        </div>
        {canWrite && (
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => navigate('/app/resources?create=1')}
          >
            新建资源
          </Button>
        )}
      </div>

      {/* 区块间距 24 */}
      <div className="flex flex-col gap-6">
        {/* 快捷操作行：M5 后端就绪，按权限点亮（原占位禁用已移除） */}
        <div className="flex gap-4">
          {canWrite && (
            <Button icon={<UploadOutlined />} onClick={() => navigate('/app/resources?create=1')}>
              上传文件
            </Button>
          )}
          {canInvite && (
            <Button icon={<TeamOutlined />} onClick={() => navigate('/app/members?invite=1')}>
              邀请成员
            </Button>
          )}
          {can('billing.view') && (
            <Button icon={<FileTextOutlined />} onClick={() => navigate('/app/billing')}>
              查看账单
            </Button>
          )}
        </div>

        {/* 用量统计卡（席位 / 存储 / AI 问答） */}
        <UsageCards />

        {/* 最近资源 */}
        <Card
          title="最近资源"
          variant="outlined"
          extra={<a onClick={() => navigate('/app/resources')}>查看全部</a>}
        >
          {isError ? (
            <Alert
              type="error"
              showIcon
              message="最近资源加载失败"
              description="网络异常或服务暂不可用，请重试。"
              action={
                <Button size="small" icon={<ReloadOutlined />} onClick={() => void refetch()}>
                  重试
                </Button>
              }
            />
          ) : (
            <List
              loading={isLoading}
              dataSource={recent}
              locale={{
                emptyText: (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="还没有资源"
                    style={{ padding: '24px 0' }}
                  >
                    {canWrite && (
                      <Button type="primary" onClick={() => navigate('/app/resources?create=1')}>
                        创建第一个资源
                      </Button>
                    )}
                  </Empty>
                ),
              }}
              renderItem={(item) => (
                <List.Item
                  actions={[
                    <a key="view" onClick={() => navigate(`/app/resources/${item.id}`)}>
                      查看
                    </a>,
                  ]}
                >
                  <List.Item.Meta
                    title={
                      <Typography.Link onClick={() => navigate(`/app/resources/${item.id}`)}>
                        {item.name}
                      </Typography.Link>
                    }
                    description={
                      <Typography.Text type="secondary">
                        {[
                          item.category ? resourceCategoryLabel(item.category) : null,
                          relativeTime(item.updatedAt),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </Typography.Text>
                    }
                  />
                </List.Item>
              )}
            />
          )}
        </Card>
      </div>
    </div>
  );
}

export default Dashboard;
