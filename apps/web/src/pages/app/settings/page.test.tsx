/**
 * 设置页（通知偏好 Tab）行为单测（11 方案 §5.1）。
 *
 * 钉三条约束：
 * 1. 告警开关灰置 + 「安全告警邮件不可关闭」提示可见（AC-07，安全告警不可关的 UI 面）
 * 2. 保存成功走 mutation 并提示（AC-08）
 * 3. 保存失败提示错误文案，开关状态保持原值（AC-08 失败回滚）
 *
 * mock 策略：settingsApi 整模块 mock（不打真实网络）；errorText mock 成固定文案，
 * 断言不依赖真实错误映射。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationPreference } from '@saas/shared';

const getPreferences = vi.fn<() => Promise<NotificationPreference>>();
const updatePreferences =
  vi.fn<(body: NotificationPreference) => Promise<NotificationPreference>>();
const getTenant =
  vi.fn<() => Promise<{ name: string; logoUrl: string | null; brandColor: string | null }>>();
const updateTenant =
  vi.fn<
    (
      body: Record<string, unknown>,
    ) => Promise<{ name: string; logoUrl: string | null; brandColor: string | null }>
  >();

vi.mock('@/shared/api/settings', () => ({
  settingsApi: {
    getNotificationPreferences: () => getPreferences(),
    updateNotificationPreferences: (body: NotificationPreference) => updatePreferences(body),
    getTenant: () => getTenant(),
    updateTenant: (body: Record<string, unknown>) => updateTenant(body),
  },
}));

vi.mock('@/shared/api/errorText', () => ({
  errorText: () => '保存失败，请重试',
}));

import SettingsPage from './page';
import { useTenantStore } from '@/stores/tenant';

const ALL_ON: NotificationPreference = {
  emailSubscription: true,
  emailMember: true,
  emailSystem: true,
  emailAlert: true,
};

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AntdApp>
        <SettingsPage />
      </AntdApp>
    </QueryClientProvider>,
  );
}

/** 等 Spin 结束、表单以初值挂载后返回四个开关（DOM 顺序同字段顺序） */
async function waitForSwitches() {
  const switches = await screen.findAllByRole('switch');
  expect(switches).toHaveLength(4);
  return switches;
}

/** antd 对两字按钮自动插空格（保 存），用正则匹配可访问名 */
const saveButton = () => screen.getByRole('button', { name: /^保\s*存$/ });

describe('设置页 · 通知偏好', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPreferences.mockResolvedValue(ALL_ON);
    updatePreferences.mockResolvedValue(ALL_ON);
    getTenant.mockResolvedValue({ name: '星河科技', logoUrl: null, brandColor: null });
    updateTenant.mockResolvedValue({ name: '星河科技', logoUrl: null, brandColor: null });
    // 默认 owner：租户设置 Tab 渲染（member 行为在独立 describe 里）
    useTenantStore.setState({
      tenants: [
        { id: 't_1', name: '星河科技', role: 'owner', status: 'active', lastActiveAt: null },
      ],
      currentTenantId: 't_1',
      tenantsLoaded: true,
    });
  });

  it('告警开关灰置且提示文案可见；其余三类按初值渲染（AC-07）', async () => {
    renderPage();
    const switches = await waitForSwitches();

    expect(switches[0]).toBeChecked(); // 订阅：初值全开
    expect(switches[3]).toBeDisabled(); // 告警：不可交互

    // extra 常驻提示（不依赖 hover）
    expect(await screen.findByText('安全告警邮件不可关闭')).toBeInTheDocument();
  });

  it('保存成功：按当前表单值调用 PUT 并提示（AC-08）', async () => {
    renderPage();
    await waitForSwitches();

    fireEvent.click(saveButton());

    await waitFor(() => expect(updatePreferences).toHaveBeenCalledTimes(1));
    expect(updatePreferences).toHaveBeenCalledWith(ALL_ON);
    expect(await screen.findByText('通知偏好已保存')).toBeInTheDocument();
  });

  it('保存失败：提示错误文案，开关保持原状态（AC-08 失败回滚）', async () => {
    updatePreferences.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    const switches = await waitForSwitches();

    fireEvent.click(saveButton());

    expect(await screen.findByText('保存失败，请重试')).toBeInTheDocument();
    expect(switches[0]).toBeChecked(); // 失败后不开关状态不变
    expect(getPreferences).toHaveBeenCalledTimes(1); // 失败不触发重新拉取
  });

  it('未保存前 GET 只拉一次；owner 看到可用的租户设置 Tab（非禁用占位）', async () => {
    renderPage();
    await waitForSwitches();

    expect(getPreferences).toHaveBeenCalledTimes(1);
    const tenantTab = screen.getByText('租户设置');
    const tab = tenantTab.closest('[role="tab"]');
    expect(tab).not.toHaveAttribute('aria-disabled', 'true');
  });
});

describe('设置页 · 租户设置（13 方案）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPreferences.mockResolvedValue(ALL_ON);
    updatePreferences.mockResolvedValue(ALL_ON);
    getTenant.mockResolvedValue({ name: '星河科技', logoUrl: null, brandColor: null });
    updateTenant.mockResolvedValue({ name: '新星科技', logoUrl: null, brandColor: null });
    useTenantStore.setState({
      tenants: [
        { id: 't_1', name: '星河科技', role: 'owner', status: 'active', lastActiveAt: null },
      ],
      currentTenantId: 't_1',
      tenantsLoaded: true,
    });
  });

  it('member 角色看不到租户设置 Tab（后端 @Roles 兜底，前端不渲染以免点击后 403）', async () => {
    useTenantStore.setState({
      tenants: [
        { id: 't_1', name: '星河科技', role: 'member', status: 'active', lastActiveAt: null },
      ],
      currentTenantId: 't_1',
      tenantsLoaded: true,
    });
    renderPage();

    await screen.findByText('安全告警邮件不可关闭');
    expect(screen.queryByText('租户设置')).not.toBeInTheDocument();
    expect(getTenant).not.toHaveBeenCalled();
  });

  it('owner：租户资料渲染进表单，改名保存走 PATCH 并提示成功', async () => {
    renderPage();

    fireEvent.click(screen.getByText('租户设置'));
    const nameInput = await screen.findByDisplayValue('星河科技');
    fireEvent.change(nameInput, { target: { value: '新星科技' } });
    fireEvent.click(screen.getByRole('button', { name: /^保\s*存$/ }));

    await waitFor(() => expect(updateTenant).toHaveBeenCalledTimes(1));
    expect(updateTenant.mock.calls[0][0]).toMatchObject({ name: '新星科技' });
    expect(await screen.findByText('租户设置已保存')).toBeInTheDocument();
  });

  it('表单含品牌主色输入与 Logo 上传入口（占位符/按钮存在性，交互细节不深测）', async () => {
    renderPage();

    fireEvent.click(screen.getByText('租户设置'));
    expect(await screen.findByPlaceholderText('#RRGGBB')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /上传\s*Logo/ })).toBeInTheDocument();
  });
});
