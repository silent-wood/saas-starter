-- CreateEnum
CREATE TYPE "FileStatus" AS ENUM ('pending', 'ready');

-- CreateEnum
-- knowledge 值：真实库中已存在（M4 前置准备时先行推入），此处补齐以与库一致
CREATE TYPE "FilePurpose" AS ENUM ('avatar', 'logo', 'attachment', 'knowledge');

-- CreateTable
CREATE TABLE "files" (
    "id" TEXT NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "purpose" "FilePurpose" NOT NULL,
    "status" "FileStatus" NOT NULL DEFAULT 'pending',
    "resource_id" TEXT,
    "uploaded_by" VARCHAR(32) NOT NULL,
    "object_key" VARCHAR(500) NOT NULL,
    "url" VARCHAR(500),
    "original_name" VARCHAR(255) NOT NULL,
    "mime_type" VARCHAR(100) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "files_tenant_id_status_idx" ON "files"("tenant_id", "status");

-- CreateIndex
CREATE INDEX "files_tenant_id_deleted_at_idx" ON "files"("tenant_id", "deleted_at");

-- CreateIndex
CREATE INDEX "files_resource_id_idx" ON "files"("resource_id");

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_resource_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
