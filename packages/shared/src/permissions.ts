// ─────────────────────────────────────────────────────────────
// RBAC 权限矩阵：后端 @Roles 与前端 usePermission 的唯一来源
// 纪律：矩阵只表达「哪个角色能进这个功能」；「admin 不能改 owner」
// 这类对象级规则属于成员管理的业务校验，不进矩阵（见 06 方案 §4.3）

import type { Role } from './roles.js';

// ─────────────────────────────────────────────────────────────
export const PERMISSIONS = {
  'resource.read': ['member', 'admin', 'owner'],
  // 07 方案 D-01 拍板：写操作收紧到 admin 起，member 只读。
  // 原型图 S3「member 不显示新建按钮、操作列只有查看」是产品定义；
  // 《技术方案设计》§4.6 原写「资源增删改 member ✅」属早期草图，已在 07 方案记偏差。
  'resource.write': ['admin', 'owner'],
  'file.upload': ['member', 'admin', 'owner'],
  'trash.manage': ['admin', 'owner'],
  'audit.view': ['admin', 'owner'],
  'member.invite': ['admin', 'owner'],
  'member.role_change': ['admin', 'owner'],
  'member.disable': ['admin', 'owner'],
  'member.remove': ['admin', 'owner'],
  'member.transfer_owner': ['owner'], // 转让仅 owner

  'billing.view': ['member', 'admin', 'owner'], // 订阅页全员可读
  'billing.subscribe': ['admin', 'owner'], // 试用 / 支付 / 续费
  'billing.cancel': ['owner'], // 取消
  'billing.refund': ['owner'], // 退款
  'tenant.update': ['admin', 'owner'],
  'knowledge.manage': ['admin', 'owner'], // 知识库上传/删除 owner/admin，问答全员（问答不设权限点，登录即可）
} as const;

export type Permission = keyof typeof PERMISSIONS;

/** 前端 usePermission().can(...) 与后端 @Roles 判定的同一个函数 */
export function canDo(role: Role, permission: Permission): boolean {
  // 断言 readonly Role[]：as const 推出的元组类型不能直接 includes(Role)
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}
