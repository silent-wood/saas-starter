/**
 * 通知偏好
 */

import * as z from 'zod';

/**
 * 通知偏好（11 号方案）：GET /settings/notification-preferences 只读懒语义
 * （无行 = 全默认 true），PUT 全量 upsert。发送侧（12 号）读它决定是否发邮件。
 */
export const notificationPreferenceSchema = z
  .object({
    /** 订阅计费类邮件：订阅成功/到期提醒/扣费回执等（M5 发送侧启用） */
    emailSubscription: z.boolean(),
    /** 成员变动邮件：邀请、角色变更、禁用/移除等（12 号 MEMBER_* 事件消费） */
    emailMember: z.boolean(),
    /** 系统公告类邮件：产品更新、维护通知等 */
    emailSystem: z.boolean(),
    /**
     * 安全告警邮件。**开关关不掉**：PUT 收到 false 服务端静默归一 true
     * （11 号 D-04 / AC-03），发送侧无需特判即满足「安全告警不可关闭」；
     * 开关控件仅作表单一致性展示。
     */
    emailAlert: z.boolean(),
  })
  // 未知字段直接拒绝：防止前端残留的旧字段悄悄进库、契约演进时静默生效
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
