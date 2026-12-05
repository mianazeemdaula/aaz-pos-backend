-- 20260416041630_catch_up_to_schema
--
-- The init migration predates most of today's schema. Installs made with
-- `db push` never noticed, but a brand-new database built only from
-- migrations failed at the next migration (column "parent_sale_id" does not
-- exist). This brings init up to the current schema.prisma. Generated with
-- `prisma migrate diff` (init -> schema.prisma) and rewritten to be idempotent:
-- on existing installs every statement is a no-op except dropping the
-- obsolete cached "balance" columns, which the code no longer reads
-- (balances are computed from the ledgers).
--
--   reviewed: drops a column (its data is lost): ALTER TABLE "customer_ledger" DROP COLUMN "balance";
--   reviewed: drops a column (its data is lost): ALTER TABLE "customers" DROP COLUMN "balance",
--   reviewed: drops a column (its data is lost): ALTER TABLE "employee_ledger" DROP COLUMN "balance";
--   reviewed: drops a column (its data is lost): ALTER TABLE "employees" DROP COLUMN "balance";
--   reviewed: drops a column (its data is lost): ALTER TABLE "supplier_ledger" DROP COLUMN "balance";
--   reviewed: drops a column (its data is lost): ALTER TABLE "suppliers" DROP COLUMN "balance",

-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "CapitalType" AS ENUM ('INVESTMENT', 'WITHDRAWAL');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "CustomerPaymentType" AS ENUM ('RECEIVED', 'SENT');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "SupplierPaymentType" AS ENUM ('SENT', 'RECEIVED');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- AlterEnum
ALTER TYPE "AdvanceStatus" ADD VALUE IF NOT EXISTS 'APPROVED';

-- AlterTable
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "opening_balance" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "customer_ledger" DROP COLUMN IF EXISTS "balance";

-- AlterTable
ALTER TABLE "customer_payments" ADD COLUMN IF NOT EXISTS "type" "CustomerPaymentType" NOT NULL DEFAULT 'RECEIVED';

-- AlterTable
ALTER TABLE "customers" DROP COLUMN IF EXISTS "balance",
ADD COLUMN IF NOT EXISTS "city" TEXT,
ADD COLUMN IF NOT EXISTS "cnic" TEXT,
ADD COLUMN IF NOT EXISTS "ntn" TEXT;

-- AlterTable
ALTER TABLE "employee_ledger" DROP COLUMN IF EXISTS "balance";

-- AlterTable
ALTER TABLE "employees" DROP COLUMN IF EXISTS "balance";

-- AlterTable
ALTER TABLE "purchases" ADD COLUMN IF NOT EXISTS "parent_purchase_id" INTEGER;

-- AlterTable
ALTER TABLE "sale_items" ADD COLUMN IF NOT EXISTS "promotionDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "promotionId" INTEGER;

-- AlterTable
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "parent_sale_id" INTEGER,
ADD COLUMN IF NOT EXISTS "promotionDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "promotionId" INTEGER;

-- AlterTable
ALTER TABLE "supplier_ledger" DROP COLUMN IF EXISTS "balance";

-- AlterTable
ALTER TABLE "supplier_payments" ADD COLUMN IF NOT EXISTS "type" "SupplierPaymentType" NOT NULL DEFAULT 'SENT';

-- AlterTable
ALTER TABLE "suppliers" DROP COLUMN IF EXISTS "balance",
ADD COLUMN IF NOT EXISTS "city" TEXT,
ADD COLUMN IF NOT EXISTS "cnic" TEXT,
ADD COLUMN IF NOT EXISTS "ntn" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "capital_entries" (
    "id" SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "type" "CapitalType" NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "note" TEXT,
    "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "capital_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "account_transfers" (
    "id" SERIAL NOT NULL,
    "from_account_id" INTEGER NOT NULL,
    "to_account_id" INTEGER NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "capital_entries_accountId_date_idx" ON "capital_entries"("accountId", "date");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "account_transfers_from_account_id_idx" ON "account_transfers"("from_account_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "account_transfers_to_account_id_idx" ON "account_transfers"("to_account_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "advance_booking_items_bookingId_idx" ON "advance_booking_items"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "advance_bookings_customerId_idx" ON "advance_bookings"("customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "categories_parentId_idx" ON "categories"("parentId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "customer_payments_accountId_idx" ON "customer_payments"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "customer_payments_customerId_idx" ON "customer_payments"("customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "employee_advances_accountId_idx" ON "employee_advances"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "employee_advances_employeeId_idx" ON "employee_advances"("employeeId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "expenses_date_idx" ON "expenses"("date");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "expenses_accountId_idx" ON "expenses"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "package_items_packageId_idx" ON "package_items"("packageId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "product_variants_productId_idx" ON "product_variants"("productId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "products_categoryId_idx" ON "products"("categoryId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "products_brandId_idx" ON "products"("brandId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "products_active_idx" ON "products"("active");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "products_name_idx" ON "products"("name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchase_items_purchaseId_idx" ON "purchase_items"("purchaseId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchase_items_productId_idx" ON "purchase_items"("productId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchase_payments_purchaseId_idx" ON "purchase_payments"("purchaseId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchase_payments_accountId_idx" ON "purchase_payments"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchases_date_idx" ON "purchases"("date");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchases_supplierId_idx" ON "purchases"("supplierId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchases_userId_idx" ON "purchases"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchases_accountId_idx" ON "purchases"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "purchases_parent_purchase_id_idx" ON "purchases"("parent_purchase_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "salary_slips_accountId_idx" ON "salary_slips"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sale_items_saleId_idx" ON "sale_items"("saleId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sale_items_variantId_idx" ON "sale_items"("variantId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sale_payments_saleId_idx" ON "sale_payments"("saleId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sale_payments_accountId_idx" ON "sale_payments"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sales_createdAt_idx" ON "sales"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sales_customerId_idx" ON "sales"("customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sales_userId_idx" ON "sales"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "sales_parent_sale_id_idx" ON "sales"("parent_sale_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "stock_movements_createdAt_idx" ON "stock_movements"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "stock_movements_referenceId_type_idx" ON "stock_movements"("referenceId", "type");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "stock_movements_accountId_idx" ON "stock_movements"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "supplier_payments_accountId_idx" ON "supplier_payments"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "supplier_payments_supplierId_idx" ON "supplier_payments"("supplierId");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "capital_entries" ADD CONSTRAINT "capital_entries_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_from_account_id_fkey" FOREIGN KEY ("from_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_to_account_id_fkey" FOREIGN KEY ("to_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "sales" ADD CONSTRAINT "sales_promotionId_fkey" FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "sales" ADD CONSTRAINT "sales_parent_sale_id_fkey" FOREIGN KEY ("parent_sale_id") REFERENCES "sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_promotionId_fkey" FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "purchases" ADD CONSTRAINT "purchases_parent_purchase_id_fkey" FOREIGN KEY ("parent_purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
