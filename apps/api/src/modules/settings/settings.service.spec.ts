/**
 * 通知偏好 service 单测（11 方案 §5.1）。
 *
 * mock prisma 直接实例化（同 cleanup.service.spec 模式），钉四条行为约束：
 * GET 只读懒语义（无行不落行）、PUT 全量 upsert、emailAlert 静默归一、
 * upsert 以 userId 为锚（个人级全局唯一）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from './settings.service.ts';

const prisma = {
  notificationPreference: {
    // 放宽为 unknown：vi.fn(async () => null) 会把 mockResolvedValueOnce 收窄成 null
    findUnique: vi.fn<(args?: unknown) => Promise<unknown>>(async () => null),
    upsert: vi.fn<(args: unknown) => Promise<unknown>>(),
  },
};

const service = new SettingsService(prisma as never);

type UpsertArg = {
  where: { userId: string };
  create: Record<string, unknown>;
  update: Record<string, unknown>;
};

beforeEach(() => {
  vi.clearAllMocks();
  // upsert 默认回传 create（落库值 = 提交归一值），用例内按需覆盖
  prisma.notificationPreference.upsert.mockImplementation(async (arg) => (arg as UpsertArg).create);
});

describe('getNotificationPreferences', () => {
  it('无行：返回四类全开默认值，且不写库（AC-01 只读懒语义）', async () => {
    const result = await service.getNotificationPreferences('u_1');

    expect(result).toEqual({
      emailSubscription: true,
      emailMember: true,
      emailSystem: true,
      emailAlert: true,
    });
    expect(prisma.notificationPreference.findUnique).toHaveBeenCalledWith({
      where: { userId: 'u_1' },
    });
    expect(prisma.notificationPreference.upsert).not.toHaveBeenCalled();
  });

  it('有行：返回行值（AC-06）', async () => {
    prisma.notificationPreference.findUnique.mockResolvedValueOnce({
      emailSubscription: false,
      emailMember: true,
      emailSystem: false,
      emailAlert: true,
    });

    expect(await service.getNotificationPreferences('u_1')).toEqual({
      emailSubscription: false,
      emailMember: true,
      emailSystem: false,
      emailAlert: true,
    });
  });
});

describe('updateNotificationPreferences', () => {
  it('全量覆盖 + emailAlert:false 静默归一为 true，响应与落库一致（AC-02/03）', async () => {
    const result = await service.updateNotificationPreferences('u_1', {
      emailSubscription: false,
      emailMember: false,
      emailSystem: false,
      emailAlert: false, // 提交 false：不报错，归一为 true
    });

    expect(result).toEqual({
      emailSubscription: false,
      emailMember: false,
      emailSystem: false,
      emailAlert: true,
    });
    const arg = prisma.notificationPreference.upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.create.emailAlert).toBe(true);
    expect(arg.update.emailAlert).toBe(true);
    expect(arg.create.emailSubscription).toBe(false);
  });

  it('upsert 以 userId 为锚点：where 走 userId 而非 id（AC-06 个人级全局唯一）', async () => {
    await service.updateNotificationPreferences('u_1', {
      emailSubscription: true,
      emailMember: true,
      emailSystem: true,
      emailAlert: true,
    });

    expect(prisma.notificationPreference.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u_1' } }),
    );
    // create 必须带 userId（首写落行），update 不带（唯一锚点已在 where）
    const arg = prisma.notificationPreference.upsert.mock.calls[0][0] as {
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.create.userId).toBe('u_1');
    expect(arg.update).not.toHaveProperty('userId');
  });

  it('全量覆盖语义：update 分支显式写四字段，不保留提交外的旧值', async () => {
    await service.updateNotificationPreferences('u_1', {
      emailSubscription: true,
      emailMember: true,
      emailSystem: true,
      emailAlert: true,
    });

    const arg = prisma.notificationPreference.upsert.mock.calls[0][0] as {
      update: Record<string, unknown>;
    };
    expect(Object.keys(arg.update).sort()).toEqual([
      'emailAlert',
      'emailMember',
      'emailSubscription',
      'emailSystem',
    ]);
  });
});
