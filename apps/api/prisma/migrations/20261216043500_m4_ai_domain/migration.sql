-- CreateEnum
CREATE TYPE "AiMessageRole" AS ENUM ('user', 'assistant');

-- CreateEnum
CREATE TYPE "AiMessageStatus" AS ENUM ('streaming', 'succeeded', 'failed', 'degraded');

-- CreateEnum
CREATE TYPE "UsageMetric" AS ENUM ('ai_calls');

-- CreateTable
CREATE TABLE "ai_documents" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "file_id" TEXT NOT NULL,
    "status" "AiDocStatus" NOT NULL DEFAULT 'processing',
    "error_message" VARCHAR(500),
    "chunk_count" INTEGER NOT NULL DEFAULT 0,
    "uploaded_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ai_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_chunks" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" vector(1024),
    "token_count" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_conversations" (
    "id" TEXT NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "user_id" VARCHAR(32) NOT NULL,
    "title" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ai_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_messages" (
    "id" TEXT NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "conversation_id" VARCHAR(32) NOT NULL,
    "user_id" VARCHAR(32) NOT NULL,
    "role" "AiMessageRole" NOT NULL,
    "content" TEXT NOT NULL,
    "status" "AiMessageStatus" NOT NULL DEFAULT 'streaming',
    "citations" JSONB,
    "tokens_in" INTEGER,
    "tokens_out" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_monthly" (
    "id" TEXT NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "metric" "UsageMetric" NOT NULL DEFAULT 'ai_calls',
    "period" VARCHAR(7) NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,
    "limit_snapshot" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "usage_monthly_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_documents_tenant_id_idx" ON "ai_documents"("tenant_id");

-- CreateIndex
CREATE INDEX "ai_chunks_tenant_id_document_id_idx" ON "ai_chunks"("tenant_id", "document_id");

-- CreateIndex
CREATE INDEX "ai_conversations_tenant_id_user_id_updated_at_idx" ON "ai_conversations"("tenant_id", "user_id", "updated_at");

-- CreateIndex
CREATE INDEX "ai_messages_conversation_id_created_at_idx" ON "ai_messages"("conversation_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "usage_monthly_tenant_id_metric_period_key" ON "usage_monthly"("tenant_id", "metric", "period");

-- AddForeignKey
ALTER TABLE "ai_documents" ADD CONSTRAINT "ai_documents_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_chunks" ADD CONSTRAINT "ai_chunks_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "ai_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- pgvector 余弦检索索引（Prisma 无法表达 Unsupported 列上的 ivfflat，手补；14-实施步骤 §2.2）
CREATE INDEX "ai_chunks_embedding_idx" ON "ai_chunks" USING ivfflat ("embedding" vector_cosine_ops) WITH (lists = 100);
-- 注：本行随后被 20261216044428（migrate dev 自动生成）删除——schema 外的索引会被
-- migrate dev 当「多余索引」回收，属预期行为。演示量级顺序扫描足够；生产部署用
-- migrate deploy（不做 diff 回收）后按需手工重建本索引。