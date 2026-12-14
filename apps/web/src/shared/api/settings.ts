import type { NotificationPreference } from '@saas/shared';
import { api } from './client';

export const settingsApi = {
  getNotificationPreferences: () =>
    api.get<NotificationPreference>('/settings/notification-preferences'),
  updateNotificationPreferences: (body: NotificationPreference) =>
    api.put<NotificationPreference>('/settings/notification-preferences', body),
};
