import { round2 } from "../../utils";
import { promotionDay } from "../../utils/promotion-dates";
import { maxInvoiceDiscount, sellingLinesOnly } from "./create-sale.rules";
import type { SaleLine, VariantMap } from "./types";

/**
 * COUPONS — a code typed at the till for money off the bill.
 *
 * The till adds the coupon amount to the invoice discount it posts, after any
 * bill promotion. The server re-checks the coupon and recognises its part of
 * the invoice discount: that part is recorded as the sale's coupon discount and
 * is exempt from the cashier's discount limit (the shop issued the coupon).
 *
 *   PERCENTAGE     % of the bill, capped at maxDiscount when set
 *   FIXED_AMOUNT   Rs off the bill
 *
 * "The bill" is the selling lines after item discounts and the bill promotion.
 * A coupon never takes the bill below cost (unless every product allows it)
 * or below zero. One coupon per sale; return and exchange carts get none.
 *
 * Mirrored on the client in aaz-pos/src/utils/coupons.ts. Keep in step.
 */

export interface CouponSnapshot {
    id: number;
    code: string;
    discountType: "PERCENTAGE" | "FIXED_AMOUNT";
    discountValue: number;
    maxDiscount: number | null;
    minPurchaseAmount: number | null;
    startDate: Date;
    endDate: Date;
    usageLimit: number | null;
    perCustomerLimit: number | null;
    customerId: number | null;
    active: boolean;
    /** Item given free from stock when the coupon applies. */
    giftVariantId?: number | null;
    giftQty?: number;
}

/** Uses so far: every sale carrying the coupon, and those of this customer. */
export interface CouponUsage {
    total: number;
    byCustomer: number;
}

/** The coupon as applied to one sale. */
export interface AppliedCoupon {
    couponId: number;
    code: string;
    amount: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Normalise what the cashier typed: codes are stored uppercase, without spaces. */
export const normaliseCouponCode = (code: unknown): string =>
    typeof code === "string" ? code.replace(/\s+/g, "").toUpperCase() : "";

/**
 * Why the coupon cannot be used, or null when it can. `billNet` and `usage`
 * are optional so the till can check a code before the cart is final; the
 * sale itself checks everything.
 */
export function couponRejection(
    c: CouponSnapshot,
    ctx: { now: Date; customerId: number | null; billNet?: number; usage?: CouponUsage }
): string | null {
    if (!c.active) return `Coupon ${c.code} is switched off`;

    // Whole days, like promotions: valid from the start day through the end day.
    const day = promotionDay(ctx.now);
    if (new Date(c.startDate) >= new Date(day.getTime() + DAY_MS)) return `Coupon ${c.code} is not valid yet`;
    if (new Date(c.endDate) < day) return `Coupon ${c.code} has expired`;

    if (c.customerId != null && c.customerId !== ctx.customerId) {
        return `Coupon ${c.code} belongs to another customer`;
    }
    if (c.perCustomerLimit != null && ctx.customerId == null) {
        return `Select the customer to use coupon ${c.code}`;
    }

    if (ctx.usage) {
        if (c.usageLimit != null && ctx.usage.total >= c.usageLimit) return `Coupon ${c.code} has been used up`;
        if (c.perCustomerLimit != null && ctx.usage.byCustomer >= c.perCustomerLimit) {
            return `This customer has already used coupon ${c.code} ${ctx.usage.byCustomer} time(s)`;
        }
    }

    if (ctx.billNet !== undefined) {
        const min = Number(c.minPurchaseAmount) || 0;
        if (min > 0 && ctx.billNet < min) return `Coupon ${c.code} needs a bill of at least Rs ${min.toFixed(2)}`;
    }
    return null;
}

/** What the coupon takes off a bill of `billNet`, before the cost-price cap. */
export function couponFaceAmount(c: CouponSnapshot, billNet: number): number {
    const value = Number(c.discountValue) || 0;
    if (value <= 0 || billNet <= 0) return 0;
    if (c.discountType === "PERCENTAGE") {
        const pct = round2((billNet * Math.min(value, 100)) / 100);
        const cap = Number(c.maxDiscount);
        return Number.isFinite(cap) && cap > 0 ? Math.min(pct, round2(cap)) : pct;
    }
    return round2(Math.min(value, billNet));
}

/** The bill a coupon applies to, and the most it may take off without going below cost. */
export function couponRoom(args: {
    lines: SaleLine[];
    variantMap: VariantMap;
    billPromotionAmount: number;
}): { billNet: number; room: number } {
    const netSubtotal = sellingLinesOnly(args.lines).reduce(
        (sum, l) => round2(sum + round2((round2(l.unitPrice) - round2(l.discount)) * l.qty)),
        0
    );
    const promo = round2(args.billPromotionAmount || 0);
    const billNet = Math.max(0, round2(netSubtotal - promo));
    const margin = maxInvoiceDiscount(args.lines, args.variantMap);
    const room = Math.max(0, round2(Math.min(netSubtotal, margin ?? Number.POSITIVE_INFINITY) - promo));
    return { billNet, room };
}

/**
 * Check the coupon against this cart and recognise its part of the invoice
 * discount left after the bill promotion. Throws the rejection reason (as an
 * Error message) when the coupon cannot be used. Usage limits are checked
 * later, under a row lock, when the sale is written.
 */
export function recogniseCoupon(args: {
    coupon: CouponSnapshot;
    lines: SaleLine[];
    variantMap: VariantMap;
    customerId: number | null;
    billPromotionAmount: number;
    /** Invoice discount still unexplained after the bill promotion. */
    remainingInvoiceDiscount: number;
    now: Date;
}): { applied: AppliedCoupon | null; cashierInvoiceDiscount: number; rejection: string | null } {
    const remaining = Math.max(0, round2(args.remainingInvoiceDiscount));
    const { billNet, room } = couponRoom(args);

    const rejection = couponRejection(args.coupon, { now: args.now, customerId: args.customerId, billNet });
    if (rejection) return { applied: null, cashierInvoiceDiscount: remaining, rejection };

    const allowance = round2(Math.min(couponFaceAmount(args.coupon, billNet), room));
    const covered = round2(Math.min(allowance, remaining));
    // A lucky-draw coupon (no discount) still counts: the sale records it and earns entries.
    if (covered <= 0 && Number(args.coupon.discountValue) > 0 && !args.coupon.giftVariantId) return { applied: null, cashierInvoiceDiscount: remaining, rejection: null };

    return {
        applied: { couponId: args.coupon.id, code: args.coupon.code, amount: covered },
        cashierInvoiceDiscount: round2(remaining - covered),
        rejection: null,
    };
}
