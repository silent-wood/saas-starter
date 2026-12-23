/**
 * 会话删除（DELETE /ai/conversations/:id）e2e（14 §9 v1.1）。
 *
 * 真实 HTTP + 真实租户扩展 + 真实 JWT。数据直接种子 ai_conversations +
 * ai_messages 行（问答全链路归 ai-documents/files e2e，这里聚焦删除接口）：
 * 本人删除后列表与回读状态、他人（同租户不同 userId）删除 404 无副作用。
 *
 * 数据清理策略同 ai-documents.e2e-spec：自建自清，afterAll 反向删
 * （ai_messages/ai_conversations → membership → tenant → user）。
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import bcrypt from 'bcrypt';
import type { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { setupApp } from './../src/setup-app.js';
import { extendedClient as prisma } from './../src/prisma/prisma.service.js';

const TAG = 'e2e-ai-conv';

describe('会话删除 (e2e)', () => {
  let app: INestApplication<App>;
  const userIds: string[] = [];
  const tenantIds: string[] = [];

  /** 两个角色在同租户：owner 建会话，member 尝试跨 userId 删除 → 404 */
  async function seedActor(role: 'owner' | 'member', tag: string, tenantId?: string) {
    const user = await prisma.user.create({
      data: {
        email: `${tag}@e2e.local`,
        nickname: tag,
        passwordHash: await bcrypt.hash('x', 4),
        emailVerifiedAt: new Date(),
      },
    });
    const tenant = tenantId
      ? await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } })
      : await prisma.tenant.create({ data: { name: tag, ownerId: user.id } });
    await prisma.membership.create({ data: { tenantId: tenant.id, userId: user.id, role } });
    userIds.push(user.id);
    if (!tenantId) tenantIds.push(tenant.id);
    const token = app.get(JwtService).sign({ sub: user.id, type: 'access' });
    return { token, tenantId: tenant.id, userId: user.id };
  }

  /** 种子一个会话 + 两条消息（user + assistant），返回会话 id */
  async function seedConversation(
    tenantId: string,
    userId: string,
    title: string,
  ): Promise<string> {
    const conv = await prisma.aiConversation.create({
      data: { tenantId, userId, title },
    });
    await prisma.aiMessage.createMany({
      data: [
        {
          tenantId,
          conversationId: conv.id,
          userId,
          role: 'user',
          content: `${title}——用户提问`,
          status: 'succeeded',
        },
        {
          tenantId,
          conversationId: conv.id,
          userId,
          role: 'assistant',
          content: '（devMode 演示回答）占位',
          status: 'succeeded',
        },
      ],
    });
    return conv.id;
  }

  const server = () => app.getHttpServer();

  function del(conversationId: string, auth: { token: string; tenantId: string }) {
    return request(server())
      .delete(`/api/v1/ai/conversations/${conversationId}`)
      .set('Authorization', `Bearer ${auth.token}`)
      .set('X-Tenant-Id', auth.tenantId);
  }

  let owner: { token: string; tenantId: string; userId: string };
  let member: { token: string; tenantId: string; userId: string };
  let convOfOwner: string;
  let convOfMember: string;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = setupApp(moduleRef.createNestApplication());
    await app.init();

    owner = await seedActor('owner', `${TAG}-owner`);
    // member 挂同租户（传 tenantId 复用），跨 userId 删除断言用
    member = await seedActor('member', `${TAG}-member`, owner.tenantId);

    convOfOwner = await seedConversation(owner.tenantId, owner.userId, `占位会话A-${TAG}`);
    convOfMember = await seedConversation(owner.tenantId, member.userId, `占位会话B-${TAG}`);
  });

  afterAll(async () => {
    await prisma.aiMessage.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.aiConversation.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.membership.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
  });

  it('本人删除：200；列表不再含；回读 404；消息被级联清空（AC-9）', async () => {
    await del(convOfOwner, owner).expect(200);

    const list = await request(server())
      .get('/api/v1/ai/conversations')
      .set('Authorization', `Bearer ${owner.token}`)
      .set('X-Tenant-Id', owner.tenantId)
      .expect(200);
    expect(list.body.data.conversations.some((c: { id: string }) => c.id === convOfOwner)).toBe(
      false,
    );

    await request(server())
      .get(`/api/v1/ai/conversations/${convOfOwner}/messages`)
      .set('Authorization', `Bearer ${owner.token}`)
      .set('X-Tenant-Id', owner.tenantId)
      .expect(404);

    // DB 级联实锤：messages 行随会话删除清零（ON DELETE CASCADE）
    expect(await prisma.aiMessage.count({ where: { conversationId: convOfOwner } })).toBe(0);
  });

  it('同租户他人删除 → 404 不泄露存在性，会话与消息无任何副作用（AC-10）', async () => {
    await del(convOfMember, owner).expect(404);

    // member 自己仍能正常回读：会话与消息原样保留
    const messages = await request(server())
      .get(`/api/v1/ai/conversations/${convOfMember}/messages`)
      .set('Authorization', `Bearer ${member.token}`)
      .set('X-Tenant-Id', member.tenantId)
      .expect(200);
    expect(messages.body.data.messages).toHaveLength(2);
    expect(await prisma.aiConversation.count({ where: { id: convOfMember } })).toBe(1);
  });

  it('member 可删除自己的会话：无 @Roles 门槛（会话是用户级数据）', async () => {
    await del(convOfMember, member).expect(200);
    expect(await prisma.aiConversation.count({ where: { id: convOfMember } })).toBe(0);
  });
});
