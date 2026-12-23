import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { PRISMA } from '../../prisma/prisma.module.ts';
import type { ExtendedPrismaClient } from '../../prisma/prisma.service.ts';
import { AuthenticatedRequest } from '../types/authenticated-request.ts';
import { ERROR_CODES } from '@saas/shared';
import { Reflector } from '@nestjs/core';
import { SKIP_TENANT_KEY } from '../decorators/skip-tenant.decorator.ts';

/** last_active_at 节流窗口（19 AC-08）：5min 内的重复活跃不写库 */
const LAST_ACTIVE_THROTTLE_MS = 5 * 60_000;

/**
 * 租户守卫：校验请求方是否有权访问 X-Tenant-Id 指定的租户。
 *
 * 执行时机：全局 JwtAuthGuard 通过之后（JwtAuthGuard 负责"你是谁"，
 * TenantGuard 负责"你在这个租户里有没有资格"）。两个守卫都注册为 APP_GUARD，
 * 且 JwtAuthGuard 在数组里排在 TenantGuard 之前（先确定 req.user.sub，本守卫才能查 membership）。
 *
 * 只做一件事：查 membership（userId + tenantId + status=active），
 * 存在则把 role 挂到 req.userRole，供后续 RBAC（Step 8.3 的 RolesGuard）使用；
 * 不存在或缺少 X-Tenant-Id 头，一律 403 TENANT_MISMATCH。
 *
 * 例外通道：标了 @SkipTenant() 的接口在第一步就 return true，既不要求头也不查库。
 * 注意它跟 @Public() 是两回事 —— @Public 只跳 JwtAuthGuard，本守卫照旧会拦。
 * /health 当初就是因为只标了 @Public 而 403，探活失败。
 */
@Injectable()
export class TenantGuard implements CanActivate {
  private readonly lastActiveSeen = new Map<string, number>();
  constructor(
    private readonly reflector: Reflector,
    @Inject(PRISMA) private readonly prisma: ExtendedPrismaClient,
  ) {}

  /** 节流 5min 的活跃时间更新。fire-and-forget：失败只吞错，绝不阻塞请求 */
  private touchLastActive(userId: string, tenantId: string): void {
    const key = `${userId}:${tenantId}`;
    const now = Date.now();
    const last = this.lastActiveSeen.get(key);
    if (last !== undefined && now - last < LAST_ACTIVE_THROTTLE_MS) return;
    this.lastActiveSeen.set(key, now);
    void this.prisma.membership
      .updateMany({ where: { userId, tenantId }, data: { lastActiveAt: new Date() } })
      .catch(() => undefined);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // 反射放在最前面：跳过判断必须早于任何取 header / 查库的动作，
    // 否则 @SkipTenant 只是「少查一次库」，仍然会因为缺头被 403
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_TENANT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    // 1) 拿租户 id：只信 X-Tenant-Id 头，不信任任何 body/query 里的 tenantId（业务纪律）
    const tenantId = req.headers['x-tenant-id'];
    if (!tenantId || typeof tenantId !== 'string') {
      throw new ForbiddenException({
        code: ERROR_CODES.TENANT_MISMATCH,
        message: '缺少租户上下文',
      });
    }
    // 2) 查 membership。注意：Membership 不在租户扩展白名单里（见 tenant.extension.ts），
    //    所以这里的查询【不会】被扩展自动加 tenantId，是干净的全量查询
    const membership = await this.prisma.membership.findFirst({
      where: {
        userId: req.user.sub, // 当前用户（JwtAuthGuard 已写入 req.user）
        tenantId,
        status: 'active', // 只有 active 的成员关系才算"有权访问"
      },
      select: { role: true },
    });

    if (!membership) {
      throw new ForbiddenException({
        code: ERROR_CODES.TENANT_MISMATCH,
        message: '无权访问该租户',
      });
    }
    // 3) 把 role 挂到请求上，供 Controller 或后续 RolesGuard 使用
    req.userRole = membership.role;
    this.touchLastActive(req.user.sub, tenantId);
    return true;
  }
}
