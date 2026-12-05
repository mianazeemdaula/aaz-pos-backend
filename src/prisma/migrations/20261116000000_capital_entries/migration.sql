-- Owner's capital: cash the owner puts into (INVESTMENT) or takes out of
-- (WITHDRAWAL) a cash or bank account. One-sided, unlike account_transfers,
-- so an investment raises the business's cash instead of moving it between
-- two of its own accounts.
--
-- Idempotent, like every migration here: installs built with `db push` run it too.

DO $$ BEGIN
    CREATE TYPE "CapitalType" AS ENUM ('INVESTMENT', 'WITHDRAWAL');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "capital_entries" (
    "id"        SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    "type"      "CapitalType" NOT NULL,
    "amount"    DOUBLE PRECISION NOT NULL,
    "note"      TEXT,
    "date"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId"    INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "capital_entries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "capital_entries_accountId_date_idx" ON "capital_entries"("accountId", "date");

DO $$ BEGIN
    ALTER TABLE "capital_entries" ADD CONSTRAINT "capital_entries_accountId_fkey"
        FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
