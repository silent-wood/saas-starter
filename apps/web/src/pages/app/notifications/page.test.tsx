/**
 * 通知中心页测试（12 方案 §3 + 筛选改造）
 *
 * 覆盖五条：列表渲染（未读态 / 类别 / 状态 Tag）、首屏请求参数不带任何筛选键、
 * 类别与状态筛选提交、点未读标题 = 已读 + 跳转、全部已读。
 *
 * ProTable 的 request 是异步的，一律用 findBy* / waitFor，不要 getBy*。
 * 时间 dateRange 的 transform 依赖 RangePicker 交互，jsdom 下不稳定，
 * 与 audit-log 同口径不进 UI 测试，由「首屏不带 from/to」+ 后端单测共同兜住。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntdApp } from 'antd';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationItem } from '@saas/shared';
import { notificationsApi } from '@/shared/api/notifications';
import NotificationsPage from './page';

const navigateMock = vi.hoisted(() => vi.fn());
vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();
  return { ...actual, useNavigate: () => navigateMock };
});
vi.mock('@/shared/api/notifications', () => ({
  notificationsApi: {
    unreadCount: vi.fn(),
    list: vi.fn(),
    markRead: vi.fn(),
    markAllRead: vi.fn(),
  },
}));

/** 一条通知。用 Partial 覆盖差异，避免每处写全 8 个字段 */
const item = (over: Partial<NotificationItem> = {}): NotificationItem => ({
  id: 'n_1',
  type: 'member.role_change',
  title: '你的角色已更新',
  category: 'member',
  body: '你在「星河科技」的角色被调整为管理员',
  linkUrl: '/app/members',
  readAt: null,
  createdAt: '2026-12-14T10:30:00.000Z',
  ...over,
});

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AntdApp>
          <NotificationsPage />
        </AntdApp>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  navigateMock.mockReset();
  vi.mocked(notificationsApi.list).mockReset();
  vi.mocked(notificationsApi.markRead).mockReset().mockResolvedValue(undefined);
  vi.mocked(notificationsApi.markAllRead).mockReset().mockResolvedValue(undefined);
  vi.mocked(notificationsApi.list).mockResolvedValue({ items: [], total: 0, unreadCount: 0 });
});

describe('NotificationsPage 列表渲染', () => {
  it('类别与状态渲染中文 Tag，时间按 YYYY-MM-DD HH:mm 格式化', async () => {
    vi.mocked(notificationsApi.list).mockResolvedValue({
      items: [
        item({ id: 'n_1', category: 'member', readAt: null }),
        item({ id: 'n_2', category: 'system', readAt: '2026-12-14T11:00:00.000Z' }),
      ],
      total: 2,
      unreadCount: 1,
    });
    renderPage();

    // 类别走 label 词表，不出现原始枚举值
    expect(await screen.findAllByText('成员')).not.toHaveLength(0);
    expect(screen.getByText('系统')).toBeInTheDocument();
    expect(screen.getByText('未读')).toBeInTheDocument();
    expect(screen.getByText('已读')).toBeInTheDocument();
    // 时区无关：断言包含「2026-12-14」即可，时分跟随本地时区
    expect(screen.getAllByText(/2026-12-14 1[08]:30/)).toHaveLength(2);
  });
});

describe('NotificationsPage 请求参数', () => {
  it('首屏只传分页参数：不带 category / status / from / to（truthy 展开不塞空键）', async () => {
    renderPage();

    await waitFor(() => expect(notificationsApi.list).toHaveBeenCalled());
    expect(vi.mocked(notificationsApi.list).mock.calls[0][0]).toEqual({
      page: 1,
      pageSize: 20,
    });
  });

  it('类别 + 状态筛选提交后进入请求参数', async () => {
    renderPage();
    await screen.findByText('通知中心');

    /**
     * 用「label[for] 锚点 + 键盘选择」操作查询区下拉：
     * - 定位：ProTable 查询区的占位符是通用「请选择」，列名在 label 上（for = dataIndex）；
     *   按序号取 combobox 不可靠——被折叠隐藏的 Select 不进无障碍树，序号会错位
     * - 选择：antd 6 的选项在 jsdom 下对 click / pointer 事件不响应，只有键盘路径
     *   （ArrowDown 移激活项 + Enter 选中）是稳定的；激活项从空开始，第 n 项要按 n+1 次
     */
    const openSelect = (dataIndex: string) => {
      // closest 的静态类型是 Element，实际是 antd 表单项 div；窄化成 HTMLElement 供取值用
      const formItem = document
        .querySelector(`label[for="${dataIndex}"]`)
        ?.closest('.ant-form-item') as HTMLElement | null;
      expect(formItem).not.toBeNull();
      fireEvent.mouseDown(formItem!.querySelector('input[role="combobox"]')!);
      return formItem!;
    };
    const comboOf = (formItem: HTMLElement) => formItem.querySelector('input[role="combobox"]')!;

    const selectOption = async (dataIndex: string, optionText: string) => {
      const formItem = openSelect(dataIndex);
      const combo = comboOf(formItem);
      const target = await screen.findByRole('option', { name: optionText });
      /**
       * 不数按键次数（初始激活位在不同挂载里不一致，数出来会差一位）：
       * 每按一次 ArrowDown 读一次 aria-activedescendant，直到目标成为激活项再回车
       */
      for (let i = 0; i < 12; i++) {
        const activeId = combo.getAttribute('aria-activedescendant');
        if (activeId && document.getElementById(activeId) === target) break;
        fireEvent.keyDown(combo, { key: 'ArrowDown', keyCode: 40 });
      }
      const activeId = combo.getAttribute('aria-activedescendant');
      expect(activeId ? document.getElementById(activeId) : null).toBe(target);
      fireEvent.keyDown(combo, { key: 'Enter', keyCode: 13 });
      // 选中后下拉收起，选中值会替换占位符——用展示文本确认值真的进了表单
      await waitFor(() =>
        expect(formItem.querySelector('.ant-select-content')?.textContent).toBe(optionText),
      );
    };

    await selectOption('category', '成员');
    await selectOption('status', '未读');

    // 两字按钮 antd 会插空格（查 询），用正则匹配
    fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }));

    await waitFor(() => {
      const last = vi.mocked(notificationsApi.list).mock.calls[
        vi.mocked(notificationsApi.list).mock.calls.length - 1
      ]![0];
      expect(last).toMatchObject({ category: 'member', status: 'unread' });
    });
  });
});

describe('NotificationsPage 已读交互', () => {
  it('点未读标题：标记已读 + 跳 linkUrl；读请求带的是通知 id', async () => {
    vi.mocked(notificationsApi.list).mockResolvedValue({
      items: [item({ id: 'n_42', title: '邀请已接受', linkUrl: '/app/members' })],
      total: 1,
      unreadCount: 1,
    });
    renderPage();

    fireEvent.click(await screen.findByText('邀请已接受'));

    // mutationFn 会收到第二个上下文参数（TanStack v5），断言只看首个入参
    await waitFor(() =>
      expect(vi.mocked(notificationsApi.markRead).mock.calls[0]![0]).toBe('n_42'),
    );
    expect(navigateMock).toHaveBeenCalledWith('/app/members');
  });

  it('点已读标题：不再发已读请求，只跳转（避免 404 NOTIFICATION_NOT_FOUND）', async () => {
    vi.mocked(notificationsApi.list).mockResolvedValue({
      items: [item({ id: 'n_7', title: '角色已调整', readAt: '2026-12-14T11:00:00.000Z' })],
      total: 1,
      unreadCount: 0,
    });
    renderPage();

    fireEvent.click(await screen.findByText('角色已调整'));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/app/members'));
    expect(notificationsApi.markRead).not.toHaveBeenCalled();
  });

  it('全部已读：调 markAllRead 并提示成功', async () => {
    vi.mocked(notificationsApi.list).mockResolvedValue({
      items: [item({ id: 'n_1' })],
      total: 1,
      unreadCount: 1,
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: '全部已读' }));

    await waitFor(() => expect(notificationsApi.markAllRead).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('已全部标记为已读')).toBeInTheDocument();
  });
});
