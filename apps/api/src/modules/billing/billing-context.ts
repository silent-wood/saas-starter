import { HttpException } from '@nestjs/common';
import { ERROR_CODES } from '@saas/shared';
import { tenantContext } from '../../prisma/tenant.extension.ts';

/**
 * 请求级租户上下文读取（与 notifications.service 的 requireTenantId 同语义）。
 * 认证 + 租户守卫是全局的，业务控制器路径必然有 store；没有 = 调用方在
 * 守卫覆盖不到的路径（job / dev 脚本）里走了用户态方法，fail-fast 而不是静默。
 */
export function requireTenantId(): string {
  const ctx = tenantContext.getStore();
  if (!ctx) {
    throw new HttpException({ code: ERROR_CODES.FORBIDDEN, message: '缺少租户上下文' }, 403);
  }
  return ctx.tenantId;
}
