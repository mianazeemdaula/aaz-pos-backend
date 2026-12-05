import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    buildPaymentPosting,
    netPaymentTotal,
    normalizePaymentType,
    parsePaymentAmount,
    paymentBalanceEffect,
    paymentCashEffect,
    PaymentValidationError,
    signedPaymentAmount,
} from "../payment-postings";

/** Ledger balance = Σdebit − Σcredit, exactly like utils/balance.ts. */
const balanceOf = (entries: { debit: number; credit: number }[]) =>
    entries.reduce((b, e) => b + e.debit - e.credit, 0);

describe("customer payments & refunds", () => {
    it("payment received credits the customer (receivable goes down)", () => {
        const p = buildPaymentPosting("customer", 500, "RECEIVED");
        assert.deepEqual(
            { amount: p.amount, type: p.type, debit: p.debit, credit: p.credit, ledgerType: p.ledgerType, isRefund: p.isRefund },
            { amount: 500, type: "RECEIVED", debit: 0, credit: 500, ledgerType: "PAYMENT", isRefund: false }
        );
    });

    it("refund (SENT) debits the customer and is logged as REFUND", () => {
        const p = buildPaymentPosting("customer", 200, "SENT");
        assert.equal(p.type, "SENT");
        assert.equal(p.debit, 200);
        assert.equal(p.credit, 0);
        assert.equal(p.ledgerType, "REFUND");
        assert.equal(p.isRefund, true);
    });

    it("sale 1000 → pay 1000 → refund 300 leaves customer balance at 300", () => {
        const sale = { debit: 1000, credit: 0 };
        const pay = buildPaymentPosting("customer", 1000, "RECEIVED");
        const refund = buildPaymentPosting("customer", 300, "SENT");
        assert.equal(balanceOf([sale, pay]), 0);
        assert.equal(balanceOf([sale, pay, refund]), 300);
    });

    it("customer refund takes cash out of the account; payment puts it in", () => {
        assert.equal(paymentCashEffect("SENT", 300), -300);
        assert.equal(paymentCashEffect("RECEIVED", 300), 300);
    });

    it("defaults unknown/missing type to RECEIVED", () => {
        assert.equal(normalizePaymentType("customer", undefined), "RECEIVED");
        assert.equal(normalizePaymentType("customer", "garbage"), "RECEIVED");
    });
});

describe("supplier payments & refunds", () => {
    it("payment SENT credits the supplier (payable goes down)", () => {
        const p = buildPaymentPosting("supplier", 800, "SENT");
        assert.equal(p.debit, 0);
        assert.equal(p.credit, 800);
        assert.equal(p.isRefund, false);
    });

    it("refund RECEIVED debits the supplier (payable goes back up)", () => {
        const p = buildPaymentPosting("supplier", 250, "RECEIVED");
        assert.equal(p.debit, 250);
        assert.equal(p.credit, 0);
        assert.equal(p.isRefund, true);
        assert.equal(p.ledgerType, "PAYMENT"); // supplier enum has no REFUND
    });

    it("purchase 2000 → pay 2000 → refund received 500 leaves payable at 500", () => {
        const purchase = { debit: 2000, credit: 0 };
        const pay = buildPaymentPosting("supplier", 2000, "SENT");
        const refund = buildPaymentPosting("supplier", 500, "RECEIVED");
        assert.equal(balanceOf([purchase, pay, refund]), 500);
    });

    it("supplier refund puts cash into the account; payment takes it out", () => {
        assert.equal(paymentCashEffect("RECEIVED", 250), 250);
        assert.equal(paymentCashEffect("SENT", 250), -250);
    });

    it("defaults unknown/missing type to SENT", () => {
        assert.equal(normalizePaymentType("supplier", undefined), "SENT");
    });
});

describe("balance effect used for previous/new balance on receipts", () => {
    it("matches the posting's debit − credit for every party/type", () => {
        for (const party of ["customer", "supplier"] as const) {
            for (const type of ["RECEIVED", "SENT"] as const) {
                const p = buildPaymentPosting(party, 123.45, type);
                assert.equal(paymentBalanceEffect(party, type, 123.45), p.debit - p.credit, `${party}/${type}`);
            }
        }
    });

    it("regression: supplier refund raises balance (old fallback had the sign flipped)", () => {
        assert.equal(paymentBalanceEffect("supplier", "RECEIVED", 100), 100);
        assert.equal(paymentBalanceEffect("supplier", "SENT", 100), -100);
    });
});

describe("amount validation", () => {
    it("rejects negative amounts instead of silently flipping them", () => {
        assert.throws(() => buildPaymentPosting("customer", -500, "RECEIVED"), PaymentValidationError);
        assert.throws(() => buildPaymentPosting("supplier", -1, "SENT"), PaymentValidationError);
    });

    it("rejects zero, NaN, Infinity and non-numeric strings", () => {
        for (const bad of [0, NaN, Infinity, "abc", "", null, undefined, {}]) {
            assert.throws(() => parsePaymentAmount(bad), PaymentValidationError, String(bad));
        }
    });

    it("accepts numeric strings and rounds to 2 decimals", () => {
        assert.equal(parsePaymentAmount("150.5"), 150.5);
        assert.equal(parsePaymentAmount(10.005), 10.01);
        assert.equal(parsePaymentAmount(0.1 + 0.2), 0.3);
    });
});

describe("report totals", () => {
    const customerRows = [
        { amount: 1000, type: "RECEIVED" },
        { amount: 300, type: "SENT" },
        { amount: 200, type: "RECEIVED" },
    ];
    const supplierRows = [
        { amount: 2000, type: "SENT" },
        { amount: 500, type: "RECEIVED" },
    ];

    it("customer total is received minus refunds", () => {
        assert.equal(netPaymentTotal("customer", customerRows), 900);
    });

    it("supplier total is paid minus refunds received", () => {
        assert.equal(netPaymentTotal("supplier", supplierRows), 1500);
    });

    it("refund rows display as negative", () => {
        assert.equal(signedPaymentAmount("customer", { amount: 300, type: "SENT" }), -300);
        assert.equal(signedPaymentAmount("supplier", { amount: 500, type: "RECEIVED" }), -500);
        assert.equal(signedPaymentAmount("supplier", { amount: 2000, type: "SENT" }), 2000);
    });
});
