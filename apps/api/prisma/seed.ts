// 种子脚本（M5）：套餐字典。PLANS 是 shared 的唯一套餐来源，这里只做幂等 upsert
// ⚠️ Prisma 7 的 PrismaClient 是「构造器类」，必须带 driver adapter（与 prisma.service.ts 同构）
// ⚠️ tsx 不会自动读 .env：首行先走 load-env（与 prisma7.config.ts / main.ts 同源，按 NODE_ENV 独占加载）
import '../src/config/load-env.ts';
import { PrismaPg } from '@prisma/adapter-pg';
import { PLANS, PLAN_CODES, type PlanCode } from '@saas/shared';
import { PrismaClient } from '../src/generated/prisma/client.js';

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

async function main() {
  for (const code of PLAN_CODES as readonly PlanCode[]) {
    const def = PLANS[code];
    await prisma.plan.upsert({
      where: { code: def.code },
      update: {
        name: def.name,
        priceCents: def.priceCents,
        seatLimit: def.seatLimit,
        aiQuotaMonthly: def.aiQuotaMonthly,
        storageLimitMb: def.storageLimitMb,
        trialDays: def.trialDays,
      },
      create: { ...def },
    });
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
