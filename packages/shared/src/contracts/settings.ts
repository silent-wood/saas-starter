/**
 * 通知偏好
 */

import * as z from 'zod';

export const notificationPreferenceSchema = z
  .object({
    /** */
    emailSubscription: z.boolean(),
    /** */
    emailMember: z.boolean(),
    emailSystem: z.boolean(),
    emailAlert: z.boolean(),
  })
  .strict();
export type NotificationPreference = z.infer<typeof notificationPreferenceSchema>;
