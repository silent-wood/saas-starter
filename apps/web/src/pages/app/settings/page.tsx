import { errorText } from '@/shared/api/errorText';
import { settingsApi } from '@/shared/api/settings';
import { ProForm, ProFormSwitch } from '@ant-design/pro-components';
import type { NotificationPreference } from '@saas/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Spin, Tabs } from 'antd';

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

export default function SettingsPage() {
  return (
    <Tabs
      defaultActiveKey="notification"
      items={[
        { key: 'notification', label: '通知偏好', children: <NotificationPreferenceForm /> },
        { key: 'tenant', label: '租户设置', children: <span>后续版本提供</span>, disabled: true },
      ]}
    />
  );
}
