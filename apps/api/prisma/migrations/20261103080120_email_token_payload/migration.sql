/*
  Warnings:

  - Added the required column `payload` to the `email_tokens` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "email_tokens" ADD COLUMN     "payload" JSONB NOT NULL;
