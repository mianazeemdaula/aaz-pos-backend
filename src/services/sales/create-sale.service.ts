import { round2 } from "../../utils";
import { assertSalePaymentRequirement, assertSalePricingPolicy } from "./create-sale.rules";
import { assertCashierPolicy } from "./cashier-policy";
import { classifyCart } from "./sale-lines";
import { buildItems, computeTotals } from "./sale-pricing";
import { recognisePromotions } from "./promotions";
import { recogniseCoupon } from "./coupons";
import type { PrepareContext, SalePlan } from "./types";
import { badRequest } from "./errors";

/**
 * CREATE SALE — goods going out.
 *
 * Owns everything specific to selling: the payment/customer requirement and
 * the cost-price + discount policy. Nothing here runs against a return line.
 */
export function prepareCreateSale(ctx: PrepareContext): SalePlan {
    const cart = classifyCart(ctx.lines);
    if (cart.hasReturnLines) {
        throw badRequest("prepareCreateSale received a return line; route the cart through prepareReturnSale");
    }

    // The posted discounts already include any promotion the till applied;
    // work out which part of each is promotional.
    const promo = recognisePromotions({
        lines: ctx.lines,
        variantMap: ctx.variantMap,
        promotions: ctx.promotions,
        isRepeatCustomer: ctx.isRepeatCustomer,
        invoiceDiscount: ctx.discount,
    });
    const lines = promo.lines;

    // A coupon covers part of what is left of the invoice discount after the bill promotion.
    let coupon = null;
    let cashierInvoiceDiscount = promo.cashierInvoiceDiscount;
    if (ctx.coupon) {
        const c = recogniseCoupon({
            coupon: ctx.coupon,
            lines,
            variantMap: ctx.variantMap,
            customerId: ctx.customerId,
            billPromotionAmount: promo.billPromotion?.amount ?? 0,
            remainingInvoiceDiscount: promo.cashierInvoiceDiscount,
            now: ctx.now ?? new Date(),
        });
        if (c.rejection) throw badRequest(c.rejection);
        coupon = c.applied;
        cashierInvoiceDiscount = c.cashierInvoiceDiscount;
    }

    assertSalePaymentRequirement({
        hasPayments: ctx.payments.length > 0,
        customerId: ctx.customerId,
    });

    assertSalePricingPolicy({
        lines,
        variantMap: ctx.variantMap,
        discount: ctx.discount,
    });

    // What this cashier is allowed to change at the till — price overrides and
    // the discount ceiling. Enforced here rather than only in the browser.
    // The part a running promotion covers is the shop's decision, not the cashier's.
    assertCashierPolicy({
        lines: promo.cashierLines,
        variantMap: ctx.variantMap,
        invoiceDiscount: cashierInvoiceDiscount,
        policy: ctx.policy,
    });

    // A gift coupon adds its item at no charge, after every price and discount check:
    // the server decides the item and quantity, never the till.
    const giftVariantId = coupon ? ctx.coupon?.giftVariantId : null;
    const giftLines = giftVariantId
        ? [{ variantId: giftVariantId, qty: Math.max(1, ctx.coupon?.giftQty ?? 1), unitPrice: 0, discount: 0, isReturn: false }]
        : [];
    if (giftVariantId && !ctx.variantMap.has(giftVariantId)) throw badRequest(`Gift item of coupon ${coupon!.code} not found`);

    return {
        kind: "SALE",
        customerId: ctx.customerId,
        userId: ctx.userId,
        parentSaleId: ctx.parentSaleId,
        note: ctx.note,
        discount: round2(ctx.discount),
        billPromotion: promo.billPromotion,
        coupon,
        taxAmount: round2(ctx.taxAmount),
        totals: computeTotals({
            lines,
            discount: ctx.discount,
            taxAmount: ctx.taxAmount,
            payments: ctx.payments,
            allowChange: true,
        }),
        items: [
            ...buildItems(lines, ctx.variantMap),
            ...buildItems(giftLines, ctx.variantMap).map(item => ({ ...item, couponGift: true })),
        ],
        lines: [...lines, ...giftLines],
        variantMap: ctx.variantMap,
    };
}
