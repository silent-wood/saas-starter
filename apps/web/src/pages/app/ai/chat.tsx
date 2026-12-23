import { aiApi, askStream } from '@/shared/api/ai';
import { errorText } from '@/shared/api/errorText';
import { DeleteOutlined, PlusOutlined, SearchOutlined, SendOutlined } from '@ant-design/icons';
import type { AiCitation, AiConversation, AiMessage, AiStreamEvent, AiUsage } from '@saas/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App,
  Button,
  Collapse,
  Input,
  Popconfirm,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
const { Paragraph, Text } = Typography;

// 空态推荐问题：点击直接填入输入框（M4 静态占位，后续可换为后端推荐）
const SUGGESTIONS = ['用量配额是怎么算的？', '支持上传哪些文件格式？', '配额用完会怎样？'];

// 时间展示：当天只显示 HH:mm，跨天补 M/D 前缀
function fmtTime(iso: string): string {
  const d = new Date(iso);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === new Date().toDateString()) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

const isToday = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();

// 选中高亮与用户气泡共用同一色源：主色 8% 透明度，避免散落多处硬编码
const HIGHLIGHT_BG = 'rgba(26, 86, 219, 0.08)';

// ── 引用来源卡片（citation 帧 → 可折叠列表，参照稿样式）──────────────
function CitationsCard({ citations }: { citations: AiCitation[] }) {
  if (citations.length === 0) return null;
  return (
    <Collapse
      ghost
      size="small"
      className="mt-2"
      items={[
        {
          key: 'cites',
          label: <Text type="secondary">引用来源（{citations.length}）</Text>,
          children: (
            <div>
              {citations.map((c) => (
                // excerpt 是切片原文前 300 字符：列表取首行做标题，悬浮看全文
                <Tooltip key={c.chunkId} title={c.excerpt}>
                  <div className="flex items-center justify-between border-b border-gray-100 py-2 last:border-b-0">
                    <Text ellipsis className="min-w-0 flex-1">
                      {c.excerpt.split('\n')[0]}
                    </Text>
                    <Text type="secondary" className="ml-3 shrink-0">
                      相关度 {c.score.toFixed(2)}
                    </Text>
                  </div>
                </Tooltip>
              ))}
            </div>
          ),
        },
      ]}
    />
  );
}

// ── 会话列表项（侧栏，选中高亮；hover 出删除，14 §9 v1.1）──────────────
function ConversationItem({
  conv,
  active,
  onSelect,
  onDelete,
  deleting,
}: {
  conv: AiConversation;
  active: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  /** 该项删除请求进行中：icon 转 loading 防重复提交 */
  deleting: boolean;
}) {
  return (
    <div
      className="group flex cursor-pointer items-center gap-1 rounded-md px-2 py-1.5"
      style={{ background: active ? HIGHLIGHT_BG : undefined }}
      onClick={() => onSelect(conv.id)}
    >
      <div className="min-w-0 flex-1">
        <Text ellipsis={{ tooltip: conv.title }} className={active ? 'text-[#1a56db]' : ''}>
          {conv.title}
        </Text>
      </div>
      {/* Popconfirm 二次确认（硬删不可恢复）；点击/确认/取消都要 stopPropagation，
          否则会冒泡到外层 div 触发会话切换 */}
      <Popconfirm
        title="删除对话？"
        description="会话与消息将永久删除，不可恢复"
        okText="删除"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        onConfirm={(e) => {
          e?.stopPropagation();
          onDelete(conv.id);
        }}
        onCancel={(e) => e?.stopPropagation()}
      >
        <Button
          type="text"
          size="small"
          danger
          icon={<DeleteOutlined />}
          loading={deleting}
          // opacity 而非 invisible：保留占位避免 hover 时标题挤压跳动；group-hover 显示
          className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
          onClick={(e) => e.stopPropagation()}
        />
      </Popconfirm>
    </div>
  );
}

function ChatTab() {
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [question, setQuestion] = useState('');
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // citation 帧带回的会话 id：新会话首问时本地没有 conversationId，
  // 流结束后用它「收养」这个会话（触发侧栏选中 + 拉取落库消息）
  const newConvIdRef = useRef<string | null>(null);

  const conversations = useQuery({
    queryKey: ['ai-conversations'],
    queryFn: aiApi.listConversations,
  });

  // 删除会话（14 §9 v1.1）：成功后刷侧栏；删的是当前打开的会话 → 回新会话空态
  const removeConversation = useMutation({
    mutationFn: aiApi.removeConversation,
    onSuccess: (_data, deletedId) => {
      void queryClient.invalidateQueries({ queryKey: ['ai-conversations'] });
      if (deletedId === conversationId) {
        setConversationId(null);
        setMessages([]);
      }
      message.success('对话已删除');
    },
    onError: (err) => message.error(errorText(err)),
  });

  /** 新建对话（14 §9 决策 1）：不调接口，回未创建会话态，首问时由 ask 隐式建。
   *  流式进行中先中断（abort 不算失败），消息区清空由 conversationId=null 兜底 */
  const startNewConversation = () => {
    abortRef.current?.abort();
    setConversationId(null);
    setMessages([]);
  };

  useEffect(() => {
    // conversationId 为空（初始态）时 messages 本来就是 []，无需同步 setState
    if (!conversationId) return;
    let alive = true;
    aiApi
      .getMessages(conversationId)
      .then((r) => {
        if (alive) setMessages(r.messages);
      })
      .catch((err) => message.error(errorText(err)));
    return () => {
      alive = false;
    };
  }, [conversationId, message]);

  const patchAssistant = (id: string, fn: (m: AiMessage) => AiMessage) =>
    setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)));

  const send = async () => {
    const q = question.trim();
    if (!q || streaming) return;
    setQuestion('');
    const userMsg: AiMessage = {
      id: `local-u-${Date.now()}`,
      role: 'user',
      content: q,
      status: 'succeeded',
      citations: null,
      createdAt: new Date().toISOString(),
    };
    const assistantId = `local-a-${Date.now()}`;
    const assistantMsg: AiMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      citations: null,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setStreaming(true);
    newConvIdRef.current = null;
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await askStream(
        // 新会话时省略 conversationId（schema 是 min(1).optional()，传 '' 会 422）
        {
          question: q,
          ...(conversationId ? { conversationId } : {}),
        },
        (event: AiStreamEvent) => {
          if (event.event === 'citation') {
            // 首帧带回会话 id：先记 ref 不 setState——此刻切换 conversationId
            // 会触发消息重取，把本地流式消息换掉、打字机就断了
            newConvIdRef.current ??= event.conversationId;
            patchAssistant(assistantId, (m) => ({ ...m, citations: event.citations }));
          } else if (event.event === 'delta') {
            patchAssistant(assistantId, (m) => ({ ...m, content: m.content + event.text }));
          } else if (event.event === 'done') {
            // done 帧带回余量（15 验收 2）：直接写缓存，前端后端数字一致
            queryClient.setQueryData<AiUsage>(['ai-usage'], event.usage);
            queryClient.invalidateQueries({ queryKey: ['ai-conversations'] });
            patchAssistant(assistantId, (m) => ({ ...m, status: 'succeeded' }));
          } else {
            patchAssistant(assistantId, (m) => ({ ...m, status: 'failed' }));
            message.error(event.message);
          }
        },
        controller.signal,
      );
    } catch (err) {
      patchAssistant(assistantId, (m) => ({ ...m, status: 'failed' }));
      // 主动中断不算失败，静默；其余按归一错误提示（QUOTA_EXCEEDED_AI 的
      // message 已带升级引导，errorText 原样透出即可）
      if (!controller.signal.aborted) message.error(errorText(err));
    } finally {
      setStreaming(false);
      abortRef.current = null;
      // 流结束后再收养新会话：此刻消息已全部落库，重取不会打断流式渲染
      if (!conversationId && newConvIdRef.current) {
        setConversationId(newConvIdRef.current);
      }
      newConvIdRef.current = null;
    }
  };

  // 侧栏会话按关键词过滤 + 今天/更早分组（参照稿布局）
  const kw = search.trim().toLowerCase();
  const all = conversations.data?.conversations ?? [];
  const filtered = kw ? all.filter((c) => c.title.toLowerCase().includes(kw)) : all;
  const groups: Array<{ label: string; items: AiConversation[] }> = [
    { label: '今天', items: filtered.filter((c) => isToday(c.createdAt)) },
    { label: '更早', items: filtered.filter((c) => !isToday(c.createdAt)) },
  ];

  return (
    // h-full 依赖 page.tsx 的 .ai-page-full 高度链（global.css），不要退回
    // h-[calc(100vh-260px)] 这类魔法数字——顶栏/页边距一变就错位
    <div className="flex h-full">
      {/* ── 侧栏：新建 + 搜索 + 分组会话列表 ── */}
      <aside className="flex w-60 shrink-0 flex-col border-r border-gray-100 pr-3">
        {/* 新建对话：conversationId 置 null 进未创建态，首问时才真正建会话（不预建空会话） */}
        <Button block icon={<PlusOutlined />} disabled={streaming} onClick={startNewConversation}>
          新建对话
        </Button>
        <Input
          allowClear
          className="mt-2"
          prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,0.35)' }} />}
          placeholder="搜索会话"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
          {conversations.isLoading ? (
            <Spin />
          ) : (
            groups.map(
              (g) =>
                g.items.length > 0 && (
                  <div key={g.label} className="mb-3">
                    <Text type="secondary" className="px-2 text-xs">
                      {g.label}
                    </Text>
                    <div className="mt-1 flex flex-col gap-0.5">
                      {g.items.map((c) => (
                        <ConversationItem
                          key={c.id}
                          conv={c}
                          active={c.id === conversationId}
                          onSelect={setConversationId}
                          onDelete={(id) => removeConversation.mutate(id)}
                          deleting={
                            removeConversation.isPending && removeConversation.variables === c.id
                          }
                        />
                      ))}
                    </div>
                  </div>
                ),
            )
          )}
          {!conversations.isLoading && filtered.length === 0 && (
            <Text type="secondary">暂无会话</Text>
          )}
        </div>
      </aside>

      {/* ── 主区：消息流 + 输入区 ── */}
      <section className="flex min-w-0 flex-1 flex-col pl-4">
        <div className="min-h-0 flex-1 overflow-y-auto pr-2">
          {messages.length === 0 ? (
            // 空态：居中欢迎语 + 推荐问题 pills（参照稿「建议提问」样式）
            <div className="flex h-full flex-col items-center justify-center gap-3">
              <Text strong className="text-base">
                向团队知识库提问
              </Text>
              <Text type="secondary">答案附带引用来源，可追溯到原文</Text>
              <Space size={8} wrap className="mt-2 justify-center">
                {SUGGESTIONS.map((s) => (
                  <Button key={s} size="small" shape="round" onClick={() => setQuestion(s)}>
                    {s}
                  </Button>
                ))}
              </Space>
            </div>
          ) : (
            messages.map((m) =>
              m.role === 'user' ? (
                // 用户消息：右对齐气泡
                <div key={m.id} className="mb-4 flex justify-end">
                  <div
                    className="max-w-[80%] whitespace-pre-wrap rounded-lg px-3 py-2"
                    style={{ background: HIGHLIGHT_BG }}
                  >
                    {m.content}
                  </div>
                </div>
              ) : (
                // 助手消息：头部（名称/时间/引用数）+ 全宽正文 + 引用卡片
                <div key={m.id} className="mb-5">
                  <Space size={8} className="mb-1">
                    <Text strong>AI 助手</Text>
                    <Text type="secondary">{fmtTime(m.createdAt)}</Text>
                    {m.citations && m.citations.length > 0 && (
                      <Text type="secondary">· 引用 {m.citations.length} 个来源</Text>
                    )}
                    {m.status === 'failed' && <Tag color="red">失败</Tag>}
                    {m.status === 'streaming' && <Text type="secondary">正在生成…</Text>}
                  </Space>
                  <Paragraph className="whitespace-pre-wrap">{m.content}</Paragraph>
                  {m.citations && <CitationsCard citations={m.citations} />}
                </div>
              ),
            )
          )}
        </div>

        {/* 输入区：大容器内嵌无边框 TextArea + 底部操作行（参照稿样式） */}
        <div className="mt-3 rounded-lg border border-gray-200 p-3">
          <Input.TextArea
            variant="borderless"
            autoSize={{ minRows: 3, maxRows: 5 }}
            placeholder="向团队知识库提问，例如：用量配额是怎么算的？"
            value={question}
            disabled={streaming}
            onChange={(e) => setQuestion(e.target.value)}
            onPressEnter={(e) => {
              // Shift+Enter 换行（保留默认行为），裸 Enter 才发送
              if (e.shiftKey) return;
              e.preventDefault();
              send();
            }}
          />
          <div className="mt-2 flex items-center justify-between">
            <Text type="secondary" className="text-xs">
              Enter 发送 · Shift + Enter 换行
            </Text>
            <Button
              type="primary"
              size="small"
              icon={<SendOutlined />}
              loading={streaming}
              disabled={!question.trim()}
              onClick={send}
            >
              发送
            </Button>
          </div>
        </div>
        <Text type="secondary" className="mt-2 text-xs">
          AI 生成内容仅供参考，请以引用来源为准
        </Text>
      </section>
    </div>
  );
}

export default ChatTab;
