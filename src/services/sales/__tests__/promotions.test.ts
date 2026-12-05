import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isPromotionEligible, promotionAllowances, promotionGross, recognisePromotions } from "../promotions";
import { prepareCreateSale } from "../create-sale.service";
import { prepareSalePlan } from "../sales.service";
import { activePromotionWhere, promotionDay } from "../../../utils/promotion-dates";
import type { PromotionSnapshot } from "../types";
import { cashierPolicy, ctx, errorFrom, linesOf, parentSale, payment, rawItem, variant, variantMapOf } from "./helpers";

let nextPromoId = 1;
const promo = (over: Partial<PromotionSnapshot> = {}): PromotionSnapshot => ({
    id: over.id ?? nextPromoId++,
    name: over.name ?? "Promo",
    discountType: over.discountType ?? "PERCENTAGE",
    discountValue: over.discountValue ?? 10,
    conditionType: over.conditionType ?? "ALL_CUSTOMERS",
    minPurchaseAmount: over.minPurchaseAmount ?? null,
    variantIds: over.variantIds ?? [],
});

const allowances = (args: {
    lines: ReturnType<typeof linesOf>;
    variants: ReturnType<typeof variant>[];
    promotions: PromotionSnapshot[];
    isRepeatCustomer?: boolean;
}) =>
    promotionAllowances({
        lines: args.lines,
        variantMap: variantMapOf(...args.variants),
        promotions: args.promotions,
        isRepeatCustomer: args.isRepeatCustomer ?? false,
    });

describe("promotions: eligibility", () => {
    it("gates a minimum-purchase promotion on the gross of the selling lines", () => {
        const p = promo({ conditionType: "MINIMUM_PURCHASE", minPurchaseAmount: 1000 });
        assert.equal(isPromotionEligible(p, { gross: 999.99, isRepeatCustomer: false }), false);
        assert.equal(isPromotionEligible(p, { gross: 1000, isRepeatCustomer: false }), true);
    });

    it("needs a repeat customer for REPEAT_CUSTOMERS", () => {
        const p = promo({ conditionType: "REPEAT_CUSTOMERS" });
        assert.equal(isPromotionEligible(p, { gross: 0, isRepeatCustomer: false }), false);
        assert.equal(isPromotionEligible(p, { gross: 0, isRepeatCustomer: true }), true);
    });

    it("ignores a product-specific promotion with no products, and a zero value", () => {
        assert.equal(isPromotionEligible(promo({ conditionType: "PRODUCT_SPECIFIC" }), { gross: 0, isRepeatCustomer: true }), false);
        assert.equal(isPromotionEligible(promo({ discountValue: 0 }), { gross: 0, isRepeatCustomer: true }), false);
    });

    it("measures gross before discounts and leaves return lines out", () => {
        const a = variant({ price: 100 });
        assert.equal(promotionGross(linesOf(rawItem(a, 3, 100, 20), rawItem(a, -1, 100))), 300);
    });
});

describe("promotions: line allowances", () => {
    it("allows a percentage off every product when no products are listed", () => {
        const a = variant({ price: 200, avgCostPrice: 100 });
        const b = variant({ price: 50, avgCostPrice: 20 });
        const { lines } = allowances({ lines: linesOf(rawItem(a, 1), rawItem(b, 2)), variants: [a, b], promotions: [promo({ id: 7, discountValue: 10 })] });
        assert.deepEqual(lines, [{ promotionId: 7, perUnit: 20 }, { promotionId: 7, perUnit: 5 }]);
    });

    it("limits a promotion to its listed variants", () => {
        const a = variant({ price: 200, avgCostPrice: 100 });
        const b = variant({ price: 50, avgCostPrice: 20 });
        const { lines } = allowances({
            lines: linesOf(rawItem(a, 1), rawItem(b, 1)),
            variants: [a, b],
            promotions: [promo({ conditionType: "PRODUCT_SPECIFIC", discountType: "FIXED_AMOUNT", discountValue: 15, variantIds: [b.id] })],
        });
        assert.equal(lines[0], null);
        assert.equal(lines[1]?.perUnit, 15);
    });

    it("picks the biggest promotion for a line", () => {
        const a = variant({ price: 200, avgCostPrice: 50 });
        const { lines } = allowances({
            lines: linesOf(rawItem(a, 1)),
            variants: [a],
            promotions: [promo({ id: 1, discountValue: 10 }), promo({ id: 2, discountType: "FIXED_AMOUNT", discountValue: 30, variantIds: [a.id] })],
        });
        assert.deepEqual(lines[0], { promotionId: 2, perUnit: 30 });
    });

    it("stops at cost, unless the product may sell below cost", () => {
        const atCost = variant({ price: 100, avgCostPrice: 80 });
        const below = variant({ price: 100, avgCostPrice: 80, saleBelowCost: true });
        const { lines } = allowances({ lines: linesOf(rawItem(atCost, 1), rawItem(below, 1)), variants: [atCost, below], promotions: [promo({ discountValue: 50 })] });
        assert.equal(lines[0]?.perUnit, 20);
        assert.equal(lines[1]?.perUnit, 50);
    });

    it("gives a return line nothing", () => {
        const a = variant({ price: 100, avgCostPrice: 10 });
        const { lines } = allowances({ lines: linesOf(rawItem(a, -1)), variants: [a], promotions: [promo({ discountValue: 50 })] });
        assert.equal(lines[0], null);
    });
});

describe("promotions: bill allowance", () => {
    it("allows a fixed amount off the bill when no products are listed", () => {
        const a = variant({ price: 500, avgCostPrice: 100 });
        const { bill } = allowances({
            lines: linesOf(rawItem(a, 4)), // gross 2000
            variants: [a],
            promotions: [promo({ id: 9, name: "Spend 2000 save 150", discountType: "FIXED_AMOUNT", discountValue: 150, conditionType: "MINIMUM_PURCHASE", minPurchaseAmount: 2000 })],
        });
        assert.deepEqual(bill, { promotionId: 9, name: "Spend 2000 save 150", amount: 150 });
    });

    it("is trimmed to the margin left after the line discounts", () => {
        const a = variant({ price: 100, avgCostPrice: 90 });
        const { bill } = allowances({
            lines: linesOf(rawItem(a, 3, 100, 5)), // margin 30, minus 15 of line discounts
            variants: [a],
            promotions: [promo({ discountType: "FIXED_AMOUNT", discountValue: 100 })],
        });
        assert.equal(bill?.amount, 15);
    });
});

describe("promotions: recognising the posted discounts", () => {
    const run = (lines: ReturnType<typeof linesOf>, variants: ReturnType<typeof variant>[], promotions: PromotionSnapshot[], invoiceDiscount = 0) =>
        recognisePromotions({ lines, variantMap: variantMapOf(...variants), promotions, isRepeatCustomer: false, invoiceDiscount });

    it("tags the promotional part of a line discount and leaves the rest to the cashier", () => {
        const a = variant({ price: 200, avgCostPrice: 50 });
        const r = run(linesOf(rawItem(a, 1, 200, 30)), [a], [promo({ id: 5, discountValue: 10 })]); // 20 allowed, 30 given
        assert.equal(r.lines[0].promotionId, 5);
        assert.equal(r.lines[0].promotionDiscount, 20);
        assert.equal(r.lines[0].discount, 30); // the posted discount is not changed
        assert.equal(r.cashierLines[0].discount, 10);
    });

    it("recognises only what was actually given", () => {
        const a = variant({ price: 200, avgCostPrice: 50 });
        const r = run(linesOf(rawItem(a, 1, 200, 5)), [a], [promo({ discountValue: 10 })]);
        assert.equal(r.lines[0].promotionDiscount, 5);
        assert.equal(r.cashierLines[0].discount, 0);
    });

    it("records nothing when no discount was given", () => {
        const a = variant({ price: 200, avgCostPrice: 50 });
        const r = run(linesOf(rawItem(a, 1)), [a], [promo({ discountValue: 10 })]);
        assert.equal(r.lines[0].promotionId, null);
        assert.equal(r.lines[0].promotionDiscount, 0);
    });

    it("splits the invoice discount into the bill promotion and the cashier's share", () => {
        const a = variant({ price: 500, avgCostPrice: 100 });
        const r = run(linesOf(rawItem(a, 4)), [a], [promo({ id: 4, name: "Bill", discountType: "FIXED_AMOUNT", discountValue: 150 })], 200);
        assert.deepEqual(r.billPromotion, { promotionId: 4, name: "Bill", amount: 150 });
        assert.equal(r.cashierInvoiceDiscount, 50);
    });
});

describe("promotions: in a sale", () => {
    it("adds nothing to the posted discounts and records the promotion", () => {
        const a = variant({ price: 200, avgCostPrice: 100 });
        const plan = prepareCreateSale(
            ctx({
                lines: linesOf(rawItem(a, 2, 200, 20)), // till applied 10%: 360
                variantMap: variantMapOf(a),
                discount: 50, // till applied the bill promotion
                payments: [payment(500)],
                promotions: [
                    promo({ id: 3, discountValue: 10 }),
                    promo({ id: 4, name: "Bill", discountType: "FIXED_AMOUNT", discountValue: 50 }),
                ],
            })
        );
        assert.equal(plan.totals.totalAmount, 310);
        assert.equal(plan.discount, 50);
        assert.deepEqual(plan.billPromotion, { promotionId: 4, name: "Bill", amount: 50 });
        assert.equal(plan.items[0].discount, 20);
        assert.equal(plan.items[0].promotionId, 3);
        assert.equal(plan.items[0].promotionDiscount, 20);
        assert.equal(plan.totals.changeAmount, 190);
    });

    it("is not discounted when the till sends no discount", () => {
        const a = variant({ price: 200, avgCostPrice: 100 });
        const plan = prepareCreateSale(
            ctx({ lines: linesOf(rawItem(a, 1)), variantMap: variantMapOf(a), payments: [payment(200)], promotions: [promo({ discountValue: 10 })] })
        );
        assert.equal(plan.totals.totalAmount, 200);
        assert.equal(plan.items[0].promotionId, null);
    });

    it("does not count the promotional part against the cashier's discount limit", () => {
        const a = variant({ price: 100, avgCostPrice: 10 });
        const plan = prepareCreateSale(
            ctx({
                lines: linesOf(rawItem(a, 1, 100, 35)), // 30 promotion + 5 cashier
                variantMap: variantMapOf(a),
                payments: [payment(100)],
                policy: cashierPolicy({ maxDiscountPercent: 10 }),
                promotions: [promo({ discountValue: 30 })],
            })
        );
        assert.equal(plan.totals.totalAmount, 65);
        assert.equal(plan.items[0].promotionDiscount, 30);
    });

    it("still holds the cashier to the limit on their own part", () => {
        const a = variant({ price: 100, avgCostPrice: 10 });
        const err = errorFrom(() =>
            prepareCreateSale(
                ctx({
                    lines: linesOf(rawItem(a, 1, 100, 50)), // 30 promotion + 20 cashier
                    variantMap: variantMapOf(a),
                    payments: [payment(100)],
                    policy: cashierPolicy({ maxDiscountPercent: 10 }),
                    promotions: [promo({ discountValue: 30 })],
                })
            )
        );
        assert.match(String(err), /above your 10% limit/);
    });

    it("exempts the bill promotion from the cashier's invoice limit", () => {
        const a = variant({ price: 500, avgCostPrice: 10 });
        assert.doesNotThrow(() =>
            prepareCreateSale(
                ctx({
                    lines: linesOf(rawItem(a, 1)),
                    variantMap: variantMapOf(a),
                    discount: 150, // 30% of the bill, all promotion
                    payments: [payment(350)],
                    policy: cashierPolicy({ maxDiscountPercent: 5 }),
                    promotions: [promo({ discountType: "FIXED_AMOUNT", discountValue: 150 })],
                })
            )
        );
    });

    it("never recognises a promotion on the returned half of an exchange", () => {
        const sold = variant({ price: 200, avgCostPrice: 50 });
        const back = variant({ price: 100, avgCostPrice: 50 });
        const plan = prepareSalePlan(
            ctx({
                lines: linesOf(rawItem(sold, 1, 200, 20), rawItem(back, -1)),
                variantMap: variantMapOf(sold, back),
                parentSale: parentSale({ id: 5, items: [{ variant: back, quantity: 1 }] }),
                parentSaleId: 5,
                payments: [payment(80)],
                promotions: [promo({ discountValue: 10 })],
            })
        );
        assert.equal(plan.kind, "EXCHANGE");
        assert.equal(plan.totals.totalAmount, 80); // 180 - 100
        assert.equal(plan.items.find(i => i.variantId === sold.id)?.promotionDiscount, 20);
        assert.equal(plan.items.find(i => i.variantId === back.id)?.promotionDiscount, 0);
    });
});

describe("promotions: dates are whole days", () => {
    it("is running for all of its last day", () => {
        const lateOnLastDay = new Date(2026, 10, 9, 23, 30); // 9 Nov, 23:30 local
        const where = activePromotionWhere(lateOnLastDay);
        assert.ok(new Date("2026-11-09") >= where.endDate.gte);
    });

    it("has started on its first day, from midnight", () => {
        const earlyOnFirstDay = new Date(2026, 10, 9, 0, 5);
        const where = activePromotionWhere(earlyOnFirstDay);
        assert.ok(new Date("2026-11-09") < where.startDate.lt);
        assert.equal(promotionDay(earlyOnFirstDay).toISOString(), "2026-11-09T00:00:00.000Z");
    });

    it("has ended the day after", () => {
        const where = activePromotionWhere(new Date(2026, 10, 10, 0, 1));
        assert.ok(!(new Date("2026-11-09") >= where.endDate.gte));
    });
});
