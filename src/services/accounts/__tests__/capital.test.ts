import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CapitalValidationError, capitalCashEffect, describeCapital, parseCapitalInput } from "../capital";

const NOW = new Date(2026, 10, 16, 14, 30, 0);
const parse = (body: Record<string, unknown>) => parseCapitalInput(body, NOW);
const rejects = (body: Record<string, unknown>, msg: RegExp) =>
    assert.throws(() => parse(body), (e: unknown) => e instanceof CapitalValidationError && msg.test((e as Error).message));

describe("capital: cash effect", () => {
    it("adds an investment and subtracts a withdrawal", () => {
        assert.equal(capitalCashEffect("INVESTMENT", 5000), 5000);
        assert.equal(capitalCashEffect("WITHDRAWAL", 5000), -5000);
        // The sign never comes from the amount.
        assert.equal(capitalCashEffect("WITHDRAWAL", -5000), -5000);
    });
});

describe("capital: input", () => {
    it("defaults to an investment and rounds to paisa", () => {
        const c = parse({ accountId: 2, amount: "1500.555" });
        assert.equal(c.type, "INVESTMENT");
        assert.equal(c.amount, 1500.56);
        assert.equal(c.note, null);
        assert.equal(c.date.getTime(), NOW.getTime());
    });

    it("keeps today's time on a YYYY-MM-DD date", () => {
        const c = parse({ accountId: 2, amount: 10, date: "2026-11-10" });
        assert.equal(c.date.getDate(), 10);
        assert.equal(c.date.getHours(), 14);
    });

    it("refuses bad input", () => {
        rejects({ amount: 10 }, /account/);
        rejects({ accountId: 2, amount: 0 }, /greater than 0/);
        rejects({ accountId: 2, amount: -5 }, /greater than 0/);
        rejects({ accountId: 2, amount: "abc" }, /greater than 0/);
        rejects({ accountId: 2, amount: 10, type: "LOAN" }, /INVESTMENT or WITHDRAWAL/);
        rejects({ accountId: 2, amount: 10, date: "2026-12-01" }, /future/);
    });

    it("describes the entry for statements", () => {
        assert.equal(describeCapital("INVESTMENT"), "Owner's capital invested");
        assert.equal(describeCapital("WITHDRAWAL", "home"), "Owner's withdrawal (drawings) — home");
    });
});
