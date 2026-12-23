-- CreateEnum
CREATE TYPE "SubStatus" AS ENUM ('none', 'trialing', 'active', 'past_due', 'canceled', 'expired');

-- CreateEnum
CREATE TYPE "TriggerSource" AS ENUM ('user', 'system', 'job', 'gateway_callback');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('paid', 'refunded', 'void', 'failed');

-- CreateEnum
CREATE TYPE "GatewayTxnType" AS ENUM ('charge', 'refund');

-- CreateEnum
CREATE TYPE "GatewayTxnStatus" AS ENUM ('success', 'failed');

-- CreateEnum
CREATE TYPE "IdemStatus" AS ENUM ('processing', 'completed', 'failed');

-- CreateEnum
CREATE TYPE "DiffType" AS ENUM ('channel_only', 'system_only', 'amount_mismatch', 'status_mismatch');

-- CreateEnum
CREATE TYPE "DiffStatus" AS ENUM ('pending', 'explained');

-- CreateTable
CREATE TABLE "plans" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(50) NOT NULL,
    "price_cents" INTEGER NOT NULL,
    "seat_limit" INTEGER NOT NULL,
    "ai_quota_monthly" INTEGER NOT NULL,
    "storage_limit_mb" INTEGER NOT NULL,
    "trial_days" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" TEXT NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "plan_id" TEXT NOT NULL,
    "status" "SubStatus" NOT NULL DEFAULT 'none',
    "trial_started_at" TIMESTAMP(3),
    "trial_ends_at" TIMESTAMP(3),
    "current_period_start" TIMESTAMP(3),
    "current_period_end" TIMESTAMP(3),
    "grace_deadline" TIMESTAMP(3),
    "canceled_at" TIMESTAMP(3),
    "cancel_mode" VARCHAR(10),
    "canceled_reason" VARCHAR(200),
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_events" (
    "id" TEXT NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "from_status" "SubStatus" NOT NULL,
    "to_status" "SubStatus" NOT NULL,
    "trigger_source" "TriggerSource" NOT NULL,
    "idem_key" VARCHAR(120),
    "invoice_id" TEXT,
    "detail" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" TEXT NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "invoice_no" VARCHAR(20) NOT NULL,
    "plan_code" VARCHAR(20) NOT NULL,
    "period_start" TIMESTAMP(3) NOT NULL,
    "period_end" TIMESTAMP(3) NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'paid',
    "idem_key" VARCHAR(120) NOT NULL,
    "gateway_txn_no" VARCHAR(64),
    "paid_at" TIMESTAMP(3),
    "refunded_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_transactions" (
    "id" TEXT NOT NULL,
    "txn_no" VARCHAR(64) NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "type" "GatewayTxnType" NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "status" "GatewayTxnStatus" NOT NULL,
    "ref_idem_key" VARCHAR(120),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gateway_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_idempotency" (
    "id" TEXT NOT NULL,
    "idem_key" VARCHAR(120) NOT NULL,
    "tenant_id" VARCHAR(32) NOT NULL,
    "request_hash" VARCHAR(64) NOT NULL,
    "result_snapshot" JSONB NOT NULL,
    "status" "IdemStatus" NOT NULL DEFAULT 'processing',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_idempotency_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reconcile_diffs" (
    "id" TEXT NOT NULL,
    "reconcile_date" DATE NOT NULL,
    "diff_type" "DiffType" NOT NULL,
    "gateway_txn_no" VARCHAR(64),
    "invoice_id" TEXT,
    "detail" JSONB,
    "status" "DiffStatus" NOT NULL DEFAULT 'pending',
    "note" VARCHAR(500),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reconcile_diffs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plans_code_key" ON "plans"("code");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_tenant_id_key" ON "subscriptions"("tenant_id");

-- CreateIndex
CREATE INDEX "subscription_events_tenant_id_created_at_idx" ON "subscription_events"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_events_idem_key_to_status_key" ON "subscription_events"("idem_key", "to_status");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_invoice_no_key" ON "invoices"("invoice_no");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_idem_key_key" ON "invoices"("idem_key");

-- CreateIndex
CREATE INDEX "invoices_tenant_id_created_at_idx" ON "invoices"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_transactions_txn_no_key" ON "gateway_transactions"("txn_no");

-- CreateIndex
CREATE INDEX "gateway_transactions_tenant_id_created_at_idx" ON "gateway_transactions"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "payment_idempotency_idem_key_key" ON "payment_idempotency"("idem_key");

-- CreateIndex
CREATE INDEX "payment_idempotency_tenant_id_updated_at_idx" ON "payment_idempotency"("tenant_id", "updated_at");

-- CreateIndex
CREATE INDEX "reconcile_diffs_reconcile_date_status_idx" ON "reconcile_diffs"("reconcile_date", "status");

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
