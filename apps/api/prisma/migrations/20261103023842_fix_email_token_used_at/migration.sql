-- 1) 修正 email_tokens 列名：schema 侧笔误写成 user_at，语义应为 used_at（已消费时间）
--    用 RENAME 而非 Prisma 默认的 DROP + ADD，保留列数据（当前表为空，但语义正确）
ALTER TABLE "email_tokens" RENAME COLUMN "user_at" TO "used_at";
