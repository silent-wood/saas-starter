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

/** 租户资料（13 租户设置）。GET /tenant 响应 = PATCH /tenant 全量回包 */
export const tenantProfileSchema = z.object({
  name: z.string().min(1).max(100),
  /** 站内下载相对路径（/api/v1/files/<id>/download），裸外链不接受（同 avatarUrl 口径） */
  logoUrl: z.string().max(500).nullable(),
  /** #RRGGBB 固定 7 字符（schema 列 VarChar(9) 留余量） */
  brandColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .nullable(),
});
export const updateTenantSchema = tenantProfileSchema.partial();
export type TenantProfile = z.infer<typeof tenantProfileSchema>;
export type UpdateTenantInput = z.infer<typeof updateTenantSchema>;
