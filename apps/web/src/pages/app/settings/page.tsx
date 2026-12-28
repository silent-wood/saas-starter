import { errorText } from '@/shared/api/errorText';
import { settingsApi } from '@/shared/api/settings';
import { useFileBlobUrl } from '@/shared/hooks/useFileBlobUrl';
import { uploadFile } from '@/shared/api/file';
import { useTenantStore } from '@/stores/tenant';
import { ProForm, ProFormSwitch, ProFormText } from '@ant-design/pro-components';
import type { NotificationPreference, TenantProfile } from '@saas/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Avatar, Button, ColorPicker, Input, Space, Spin, Tabs, Upload } from 'antd';
import { UploadOutlined } from '@ant-design/icons';

function NotificationPreferenceForm() {
  const { message } = App.useApp();
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['notification-preferences'],
    queryFn: settingsApi.getNotificationPreferences,
  });
  const save = useMutation({
    mutationFn: settingsApi.updateNotificationPreferences,
    onSuccess: (result) => {
      queryClient.setQueryData(['notification-preferences'], result);
      message.success('通知偏好已保存');
    },
    onError: (err) => message.error(errorText(err)),
  });

  // isLoading 期间不渲染表单：保证 initialValues 只在拿到 data 后挂载生效
  if (isLoading) return <Spin />;
  return (
    <ProForm<NotificationPreference>
      initialValues={data}
      layout="horizontal"
      // 返回 Promise 让 ProForm 自动锁定提交按钮：请求期间按钮 loading + 不可重复提交
      // （限流在后端兜底，但正常用户的双击抖动不该产生第二次 PUT）
      onFinish={async (values) => {
        // 失败提示由 mutation onError 统一弹；这里吞掉 rejection 让 ProForm 正常复位
        await save.mutateAsync(values).catch(() => undefined);
      }}
      submitter={{
        searchConfig: { submitText: '保存' },
        resetButtonProps: { hidden: true },
      }}
    >
      <ProFormSwitch name="emailSubscription" label="订阅通知" />
      <ProFormSwitch name="emailMember" label="成员通知" />
      <ProFormSwitch name="emailSystem" label="系统通知" />
      {/* AC-07：安全告警不可关闭——UI 灰置 + 常驻提示（extra 优于 tooltip：不依赖 hover）；
          后端 PUT 仍会归一为 true 兜底 */}
      <ProFormSwitch name="emailAlert" label="告警通知" disabled extra="安全告警邮件不可关闭" />
    </ProForm>
  );
}

/**
 * 品牌主色输入：ColorPicker（hex 格式）+ 文本框双向绑定。
 * 自定义受控壳而不是 ProFormColorPicker：antd 6 的 Color 值是对象，
 * 表单里统一收敛成 #RRGGBB 字符串，提交侧无需再做归一
 */
function HexColorField({
  value,
  onChange,
}: {
  value?: string | null;
  onChange?: (v: string | null) => void;
}) {
  return (
    <Space>
      <ColorPicker
        value={value ?? undefined}
        format="hex"
        disabledAlpha
        allowClear
        onChange={(color) => onChange?.(color.toHexString())}
        onClear={() => onChange?.(null)}
      />
      <Input
        style={{ width: 120 }}
        placeholder="#RRGGBB"
        value={value ?? ''}
        onChange={(e) => {
          const v = e.target.value.trim();
          onChange?.(v === '' ? null : v); // 合法性由 ProForm rules + 后端 zod 双层把关
        }}
      />
      {/* 页内即时预览：所见即所得（全局主题化不在本期范围，见 13 方案 D-05） */}
      <span
        className="inline-block h-6 w-6 rounded border"
        style={{ background: value ?? undefined }}
        aria-label="主色预览"
      />
    </Space>
  );
}

/** Logo：上传即保存（独立于下方表单，presign purpose=logo 链路复用 09） */
function LogoField({ logoUrl }: { logoUrl: string | null }) {
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const blobUrl = useFileBlobUrl(logoUrl);
  const save = useMutation({
    mutationFn: (url: string | null) => settingsApi.updateTenant({ logoUrl: url }),
    onSuccess: (result) => {
      queryClient.setQueryData(['tenant-profile'], result);
      message.success(result.logoUrl ? 'Logo 已更新' : 'Logo 已移除');
    },
    onError: (err) => message.error(errorText(err)),
  });

  return (
    <Space className="mb-6">
      {/* logoUrl 是站内相对路径，裸 img src 会 401，必须走 blob 下载（useFileBlobUrl） */}
      <Avatar shape="square" size={64} src={blobUrl}>
        团
      </Avatar>
      <Upload
        accept="image/*"
        showUploadList={false}
        maxCount={1}
        beforeUpload={(file) => {
          // 返回 false 阻断 antd 默认上传，由我们走 presign → PUT → confirm 链路后
          // 用返回的站内地址 PATCH 租户资料（上传即保存，无「先选后存」两步）
          void (async () => {
            try {
              const meta = await uploadFile(file, 'logo');
              save.mutate(meta.url);
            } catch (err) {
              message.error(errorText(err));
            }
          })();
          return false;
        }}
      >
        <Button icon={<UploadOutlined />} loading={save.isPending}>
          上传 Logo
        </Button>
      </Upload>
      {logoUrl && (
        <Button onClick={() => save.mutate(null)} disabled={save.isPending}>
          移除
        </Button>
      )}
    </Space>
  );
}

function TenantSettingsForm() {
  const { message } = App.useApp();
  const queryClient = useQueryClient();

  const { data: profile, isLoading } = useQuery({
    queryKey: ['tenant-profile'],
    queryFn: settingsApi.getTenant,
  });
  const save = useMutation({
    mutationFn: settingsApi.updateTenant,
    onSuccess: (result) => {
      queryClient.setQueryData(['tenant-profile'], result);
      // 改名同步：顶栏团队名 / 下拉列表的数据源是 ['tenants']，失效重拉让改名即时生效
      void queryClient.invalidateQueries({ queryKey: ['tenants'] });
      message.success('租户设置已保存');
    },
    onError: (err) => message.error(errorText(err)),
  });

  if (isLoading) return <Spin />;
  if (!profile) return null;

  return (
    <div>
      <LogoField logoUrl={profile.logoUrl} />
      <ProForm<TenantProfile>
        initialValues={profile}
        layout="horizontal"
        onFinish={async (values) => {
          await save.mutateAsync(values as never).catch(() => undefined);
        }}
        submitter={{ searchConfig: { submitText: '保存' }, resetButtonProps: { hidden: true } }}
      >
        <ProFormText
          name="name"
          label="团队名称"
          rules={[
            { required: true, message: '团队名称不能为空' },
            { max: 100, message: '团队名称最长 100 字' },
          ]}
        />
        <ProForm.Item name="brandColor" label="品牌主色">
          <HexColorField />
        </ProForm.Item>
      </ProForm>
    </div>
  );
}

export default function SettingsPage() {
  // member 无租户级设置权限（后端 @Roles 兜底 403）：不渲染该 Tab，而不是渲染后再报错
  const currentTenant = useTenantStore((s) => s.tenants.find((t) => t.id === s.currentTenantId));
  const canManageTenant = currentTenant?.role === 'owner' || currentTenant?.role === 'admin';

  return (
    <Tabs
      defaultActiveKey="notification"
      items={[
        { key: 'notification', label: '通知偏好', children: <NotificationPreferenceForm /> },
        ...(canManageTenant
          ? [{ key: 'tenant', label: '租户设置', children: <TenantSettingsForm /> }]
          : []),
      ]}
    />
  );
}
