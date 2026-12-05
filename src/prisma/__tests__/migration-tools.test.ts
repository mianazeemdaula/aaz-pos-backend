import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isEmptyDiff, makeIdempotent, nextMigrationFolder, slugifyMigrationName, withoutIntentionalExtras } from "../migration-sql";
import { compareSchema, type SchemaShape } from "../schema-manifest";

// Shaped like real `prisma migrate diff --script` output for PostgreSQL.
const PRISMA_SQL = `-- CreateEnum
CREATE TYPE "CapitalType" AS ENUM ('INVESTMENT', 'WITHDRAWAL');

-- AlterEnum
ALTER TYPE "AccountType" ADD VALUE 'CONTRA';

-- AlterTable
ALTER TABLE "sales" ADD COLUMN     "promotionDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN     "promotionId" INTEGER;

-- CreateTable
CREATE TABLE "capital_entries" (
    "id" SERIAL NOT NULL,
    "accountId" INTEGER NOT NULL,
    CONSTRAINT "capital_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "capital_entries_accountId_date_idx" ON "capital_entries"("accountId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "x_code_key" ON "x"("code");

-- AddForeignKey
ALTER TABLE "capital_entries" ADD CONSTRAINT "capital_entries_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- DropIndex
DROP INDEX "old_idx";
`;

describe("migration:new — idempotent SQL", () => {
    const { sql, warnings } = makeIdempotent(PRISMA_SQL);

    it("guards every create so the migration can run twice", () => {
        assert.match(sql, /DO \$\$ BEGIN\n    CREATE TYPE "CapitalType"[\s\S]*?WHEN duplicate_object THEN NULL;\nEND \$\$;/);
        assert.match(sql, /ALTER TYPE "AccountType" ADD VALUE IF NOT EXISTS 'CONTRA';/);
        assert.match(sql, /ADD COLUMN IF NOT EXISTS "promotionDiscount"/);
        assert.match(sql, /ADD COLUMN IF NOT EXISTS "promotionId"/);
        assert.match(sql, /CREATE TABLE IF NOT EXISTS "capital_entries"/);
        assert.match(sql, /CREATE INDEX IF NOT EXISTS "capital_entries_accountId_date_idx"/);
        assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "x_code_key"/);
        assert.match(sql, /DO \$\$ BEGIN\n    ALTER TABLE "capital_entries" ADD CONSTRAINT/);
        assert.match(sql, /DROP INDEX IF EXISTS "old_idx";/);
    });

    it("keeps Prisma's section comments and adds no warnings for safe changes", () => {
        assert.match(sql, /-- CreateTable\nCREATE TABLE IF NOT EXISTS/);
        assert.deepEqual(warnings, []);
    });

    it("is stable when run on its own output", () => {
        assert.equal(makeIdempotent(sql).sql, sql);
    });

    it("flags statements that can lose data", () => {
        const risky = makeIdempotent(`-- AlterTable
ALTER TABLE "sales" DROP COLUMN "note";

-- AlterTable
ALTER TABLE "products" ALTER COLUMN "name" SET NOT NULL;

-- DropTable
DROP TABLE "legacy";
`);
        assert.match(risky.sql, /DROP COLUMN IF EXISTS "note"/);
        assert.match(risky.sql, /DROP TABLE IF EXISTS "legacy"/);
        assert.equal(risky.warnings.length, 3);
        assert.ok(risky.warnings.some((w) => w.startsWith("drops a column")));
        assert.ok(risky.warnings.some((w) => w.startsWith("makes a column required")));
        assert.ok(risky.warnings.some((w) => w.startsWith("drops a table")));
    });

    it("ignores intentional search indexes but keeps real drift", () => {
        const diff = `-- DropIndex
DROP INDEX "customers_name_trgm_idx";

-- DropIndex
DROP INDEX "sales_note_idx";

-- AlterTable
ALTER TABLE "sales" ADD COLUMN     "x" INTEGER;
`;
        const left = withoutIntentionalExtras(diff);
        assert.doesNotMatch(left, /trgm/);
        assert.match(left, /DROP INDEX "sales_note_idx"/);
        assert.match(left, /ADD COLUMN/);
        assert.equal(isEmptyDiff(withoutIntentionalExtras('-- DropIndex\nDROP INDEX "products_name_trgm_idx";\n')), true);
    });

    it("recognises an empty diff", () => {
        assert.equal(isEmptyDiff("-- This is an empty migration.\n"), true);
        assert.equal(isEmptyDiff(""), true);
        assert.equal(isEmptyDiff(PRISMA_SQL), false);
    });
});

describe("migration:new — naming", () => {
    it("slugifies names", () => {
        assert.equal(slugifyMigrationName("  Add Capital Entries! "), "add_capital_entries");
        assert.equal(slugifyMigrationName("***"), "");
    });

    it("always sorts after existing migrations", () => {
        const now = new Date(2026, 10, 16, 9, 5, 7);
        assert.equal(nextMigrationFolder("x", ["20261109000000_a"], now), "20261116090507_x");
        // An existing folder dated later than now (hand-written, e.g. 20261120000000) still comes first.
        assert.equal(nextMigrationFolder("x", ["20261120000000_future"], now), "20261120000001_x");
    });
});

describe("schema check — compare", () => {
    const expected: SchemaShape = {
        tables: {
            sales: { id: { type: "int4", nullable: false }, promotionId: { type: "int4", nullable: true } },
            capital_entries: { id: { type: "int4", nullable: false } },
        },
        enums: { CapitalType: ["INVESTMENT", "WITHDRAWAL"] },
    };

    it("passes an identical database", () => {
        const r = compareSchema(expected, expected, { shipped: ["a", "b"], applied: ["a", "b"] });
        assert.equal(r.ok, true);
        assert.deepEqual(r.problems, []);
        assert.deepEqual(r.pendingMigrations, []);
    });

    it("reports what a missed --migrate leaves behind", () => {
        const live: SchemaShape = {
            tables: { sales: { id: { type: "int4", nullable: false } }, old_table: { id: { type: "int4", nullable: false } } },
            enums: { CapitalType: ["INVESTMENT"] },
        };
        const r = compareSchema(expected, live, { shipped: ["a", "b"], applied: ["a"] });
        assert.equal(r.ok, false);
        assert.deepEqual(r.problems, [
            'Missing column "sales"."promotionId"',
            'Missing table "capital_entries"',
            "Enum \"CapitalType\" is missing 'WITHDRAWAL'",
        ]);
        assert.deepEqual(r.pendingMigrations, ["b"]);
        assert.ok(r.notes.includes('Extra table "old_table" (not used by this version)'));
    });

    it("reports a changed column type", () => {
        const live: SchemaShape = {
            tables: { ...expected.tables, sales: { id: { type: "int8", nullable: false }, promotionId: { type: "int4", nullable: true } } },
            enums: expected.enums,
        };
        assert.deepEqual(compareSchema(expected, live).problems, ['Column "sales"."id" is int8, expected int4']);
    });
});
