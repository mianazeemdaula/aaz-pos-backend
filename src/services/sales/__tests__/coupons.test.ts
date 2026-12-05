import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { couponFaceAmount, couponRejection, normaliseCouponCode, recogniseCoupon, type CouponSnapshot } from "../coupons";
import { prepareCreateSale } from "../create-sale.service";
import { prepareSalePlan } from "../sales.service";
import { cashierPolicy, ctx, errorFrom, linesOf, payment, rawItem, variant, variantMapOf } from "./helpers";

const NOW = new Date(2026, 11, 5, 15, 0); // 5 Dec 2026, 3 pm local
const day = (d: number) => new Date(Date.UTC(2026, 11, d));

const coupon = (over: Partial<CouponSnapshot> = {}): CouponSnapshot => ({
    id: 1,
    code: "EID500",
    discountType: "FIXED_AMOUNT",
    discountValue: 500,
    maxDiscount: null,
    minPurchaseAmount: null,
    startDate: day(1),
    endDate: day(5),
    usageLimit: null,
    perCustomerLimit: null,
    customerId: null,
    active: true,
    ...over,
});

describe("coupon codes", () => {
    it("are matched without case or spaces", () => {
        assert.equal(normaliseCouponCode(" eid 500 "), "EID500");
        assert.equal(normaliseCouponCode(undefined), "");
    });
});

describe("couponRejection", () => {
    const ok = { now: NOW, customerId: null };

    it("accepts a running coupon through the whole last day", () => {
        assert.equal(couponRejection(coupon(), ok), null);
        assert.equal(couponRejection(coupon({ startDate: day(5), endDate: day(5) }), ok), null);
    });

    it("refuses switched-off, future and expired coupons", () => {
        assert.match(String(couponRejection(coupon({ active: false }), ok)), /switched off/);
        assert.match(String(couponRejection(coupon({ startDate: day(6), endDate: day(9) }), ok)), /not valid yet/);
        assert.match(String(couponRejection(coupon({ endDate: day(4) }), ok)), /expired/);
    });

    it("binds a customer coupon to that customer", () => {
        assert.match(String(couponRejection(coupon({ customerId: 9 }), ok)), /another customer/);
        assert.equal(couponRejection(coupon({ customerId: 9 }), { now: NOW, customerId: 9 }), null);
    });

    it("needs a customer for a per-customer limit and enforces both limits", () => {
        assert.match(String(couponRejection(coupon({ perCustomerLimit: 1 }), ok)), /Select the customer/);
        assert.match(
            String(couponRejection(coupon({ usageLimit: 10 }), { ...ok, usage: { total: 10, byCustomer: 0 } })),
            /used up/
        );
        assert.match(
            String(couponRejection(coupon({ perCustomerLimit: 1 }), { now: NOW, customerId: 3, usage: { total: 4, byCustomer: 1 } })),
            /already used/
        );
        assert.equal(couponRejection(coupon({ usageLimit: 10 }), { ...ok, usage: { total: 9, byCustomer: 0 } }), null);
    });

    it("checks the bill minimum when the bill is known", () => {
        const c = coupon({ minPurchaseAmount: 1000 });
        assert.match(String(couponRejection(c, { ...ok, billNet: 999 })), /at least Rs 1000\.00/);
        assert.equal(couponRejection(c, { ...ok, billNet: 1000 }), null);
    });
});

describe("couponFaceAmount", () => {
    it("takes a percentage of the bill, capped by maxDiscount", () => {
        assert.equal(couponFaceAmount(coupon({ discountType: "PERCENTAGE", discountValue: 10 }), 3000), 300);
        assert.equal(couponFaceAmount(coupon({ discountType: "PERCENTAGE", discountValue: 10, maxDiscount: 200 }), 3000), 200);
    });

    it("never takes more than the bill", () => {
        assert.equal(couponFaceAmount(coupon({ discountValue: 500 }), 300), 300);
    });
});

describe("recogniseCoupon", () => {
    // Cost 60 a unit: 10 units at 100 leave Rs 400 of margin.
    const tea = variant({ name: "Tea", price: 100, avgCostPrice: 60 });
    const args = (over: Partial<Parameters<typeof recogniseCoupon>[0]> = {}) => ({
        coupon: coupon(),
        lines: linesOf(rawItem(tea, 10)),
        variantMap: variantMapOf(tea),
        customerId: null,
        billPromotionAmount: 0,
        remainingInvoiceDiscount: 500,
        now: NOW,
        ...over,
    });

    it("never takes the bill below cost", () => {
        const r = recogniseCoupon(args());
        assert.deepEqual(r.applied, { couponId: 1, code: "EID500", amount: 400 });
        assert.equal(r.cashierInvoiceDiscount, 100);
    });

    it("leaves room for the bill promotion first", () => {
        const r = recogniseCoupon(args({ billPromotionAmount: 150, remainingInvoiceDiscount: 500 }));
        assert.equal(r.applied?.amount, 250);
    });

    it("only covers what the till actually posted", () => {
        const r = recogniseCoupon(args({ remainingInvoiceDiscount: 120 }));
        assert.equal(r.applied?.amount, 120);
        assert.equal(r.cashierInvoiceDiscount, 0);
    });
});

describe("coupons in the sale pipeline", () => {
    const tea = variant({ name: "Tea", price: 100, avgCostPrice: 40 });

    it("records the coupon and keeps it out of the cashier's discount limit", () => {
        const plan = prepareCreateSale(
            ctx({
                lines: linesOf(rawItem(tea, 10)),
                variantMap: variantMapOf(tea),
                discount: 500,
                payments: [payment(500)],
                policy: cashierPolicy({ maxDiscountPercent: 5 }),
                coupon: coupon(),
                now: NOW,
            })
        );
        assert.deepEqual(plan.coupon, { couponId: 1, code: "EID500", amount: 500 });
        assert.equal(plan.totals.totalAmount, 500);
    });

    it("refuses an invalid coupon", () => {
        const err = errorFrom(() =>
            prepareCreateSale(
                ctx({
                    lines: linesOf(rawItem(tea, 1)),
                    variantMap: variantMapOf(tea),
                    discount: 50,
                    payments: [payment(50)],
                    coupon: coupon({ endDate: day(1) }),
                    now: NOW,
                })
            )
        );
        assert.match(String(err), /expired/);
    });

    it("refuses a coupon on a return cart", () => {
        const err = errorFrom(() =>
            prepareSalePlan(
                ctx({
                    lines: linesOf(rawItem(tea, -1)),
                    variantMap: variantMapOf(tea),
                    payments: [payment(-100)],
                    customerId: 1,
                    coupon: coupon(),
                    now: NOW,
                })
            )
        );
        assert.match(String(err), /sales only/);
    });
});

describe("lucky-draw-only coupons", () => {
    it("are recorded on the sale with nothing off", () => {
        const tea = variant({ name: "Tea", price: 100, avgCostPrice: 40 });
        const r = recogniseCoupon({
            coupon: coupon({ discountValue: 0, minPurchaseAmount: 500 }),
            lines: linesOf(rawItem(tea, 10)),
            variantMap: variantMapOf(tea),
            customerId: null,
            billPromotionAmount: 0,
            remainingInvoiceDiscount: 0,
            now: NOW,
        });
        assert.deepEqual(r.applied, { couponId: 1, code: "EID500", amount: 0 });
        assert.equal(r.rejection, null);
    });
});

describe("gift coupons", () => {
    const tea = variant({ name: "Tea", price: 100, avgCostPrice: 40 });
    const mug = variant({ name: "Mug", price: 250, avgCostPrice: 120 });

    it("add the gift item free, out of stock and at cost, without changing the bill", () => {
        const plan = prepareCreateSale(
            ctx({
                lines: linesOf(rawItem(tea, 10)),
                variantMap: variantMapOf(tea, mug),
                payments: [payment(1000)],
                coupon: coupon({ discountValue: 0, giftVariantId: mug.id, giftQty: 2, minPurchaseAmount: 500 }),
                now: NOW,
            })
        );
        const gift = plan.items.find(i => i.couponGift);
        assert.ok(gift);
        assert.equal(gift.variantId, mug.id);
        assert.equal(gift.quantity, 2);
        assert.equal(gift.totalPrice, 0);
        assert.equal(gift.avgCostPrice, 120);
        assert.equal(plan.totals.totalAmount, 1000);
        assert.ok(plan.lines.some(l => l.variantId === mug.id && l.qty === 2));
        assert.deepEqual(plan.coupon, { couponId: 1, code: "EID500", amount: 0 });
    });

    it("give nothing when the bill is below the minimum", () => {
        const err = errorFrom(() =>
            prepareCreateSale(
                ctx({
                    lines: linesOf(rawItem(tea, 1)),
                    variantMap: variantMapOf(tea, mug),
                    payments: [payment(100)],
                    coupon: coupon({ discountValue: 0, giftVariantId: mug.id, minPurchaseAmount: 500 }),
                    now: NOW,
                })
            )
        );
        assert.match(String(err), /at least/);
    });
});
