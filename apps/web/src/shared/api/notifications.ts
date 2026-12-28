import type { NotificationListQuery, NotificationListResult } from '@saas/shared';
import { api } from './client';

export const notificationsApi = {
  unreadCount: () => api.get<{ count: number }>('/notifications/unread-count'),
  list: (params?: Partial<NotificationListQuery>) =>
    api.get<NotificationListResult>('/notifications', { params }),
  markRead: (id: string) => api.patch(`/notifications/${id}/read`),
  markAllRead: () => api.post('/notifications/read-all'),
};
