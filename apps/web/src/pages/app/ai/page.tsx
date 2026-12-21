import { aiApi } from '@/shared/api/ai';
import { useQuery } from '@tanstack/react-query';
import { Tag } from 'antd';
import ChatTab from './chat';
import KnowledgeTab from './knowledge';
import { PageContainer } from '@ant-design/pro-components';

// ── 用量徽标（15 §6：Tab 栏右侧常驻「本月用量 x / 20」）──────────
function UsageBadge() {
  const { data, isLoading } = useQuery({ queryKey: ['ai-usage'], queryFn: aiApi.getUsage });
  if (isLoading || !data) return null;
  const full = data.used >= data.limit;

  return (
    <Tag color={full ? 'red' : 'blue'} data-testid="ai-usage">
      本月用量 {data.used} / {data.limit}
    </Tag>
  );
}

export default function AiPage() {
  return (
    <PageContainer
      ghost
      header={{
        title: false,
        breadcrumb: {},
      }}
      tabList={[
        { key: 'chat', tab: '问答', children: <ChatTab /> },
        { key: 'knowledge', tab: '知识库', children: <KnowledgeTab /> },
      ]}
      className="bg-white px-4 ai-page-full"
    ></PageContainer>
  );
}
