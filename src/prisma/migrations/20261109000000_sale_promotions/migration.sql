-- Promotions applied at the till.
--
-- A sale line records the promotion that discounted it and the per-unit amount
-- (already included in sale_items.discount); a sale records a bill-level
-- promotion (already included in sales.discount). Keeping the promotion part
-- separate lets reports tell promotional discounts from manual ones.
--
-- Idempotent, like every migration here: installs built with `db push` run it too.

ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "promotionId" INTEGER;
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "promotionDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "sale_items" ADD COLUMN IF NOT EXISTS "promotionId" INTEGER;
ALTER TABLE "sale_items" ADD COLUMN IF NOT EXISTS "promotionDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0;

DO $$ BEGIN
    ALTER TABLE "sales" ADD CONSTRAINT "sales_promotionId_fkey"
        FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_promotionId_fkey"
        FOREIGN KEY ("promotionId") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
