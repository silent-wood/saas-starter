import type { NotificationPreference, TenantProfile, UpdateTenantInput } from '@saas/shared';
import { api } from './client';

export const settingsApi = {
  getNotificationPreferences: () =>
    api.get<NotificationPreference>('/settings/notification-preferences'),
  updateNotificationPreferences: (body: NotificationPreference) =>
    api.put<NotificationPreference>('/settings/notification-preferences', body),
  /** 租户设置（13 方案）：owner/admin，后端 @Roles 兜底 */
  getTenant: () => api.get<TenantProfile>('/settings/tenant'),
  updateTenant: (body: UpdateTenantInput) => api.patch<TenantProfile>('/settings/tenant', body),
};
