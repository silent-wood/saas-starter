-- AlterTable
ALTER TABLE "files" ADD COLUMN     "chunk_size" INTEGER,
ADD COLUMN     "total_parts" INTEGER;
