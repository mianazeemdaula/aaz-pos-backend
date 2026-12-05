import { round2 } from "../../utils";
import { maxInvoiceDiscount, sellingLinesOnly, variantUnitCost } from "./create-sale.rules";
import type { BillPromotion, PromotionSnapshot, SaleLine, VariantMap } from "./types";

/**
 * PROMOTIONS — discounts the shop has set up.
 *
 * The till writes a running promotion straight into the line's discount field
 * (and a bill promotion into the invoice discount field), where the cashier
 * sees it and may change it. So the discounts posted already include any
 * promotion; nothing is added here. What the server does is work out each
 * promotion's *allowance* and recognise the part of a posted discount that is
 * covered by it:
 *   • that part is recorded as the line's / bill's promotion discount, and
 *   • it is exempt from the cashier's discount limit — the promotion is the
 *     shop's decision, not the cashier's.
 *
 * Mirrored on the client in aaz-pos/src/utils/promotions.ts. Keep in step.
 *
 * Eligibility (conditionType):
 *   ALL_CUSTOMERS     always
 *   MINIMUM_PURCHASE  gross value of the selling lines >= minPurchaseAmount
 *   REPEAT_CUSTOMERS  the customer has bought before
 *   PRODUCT_SPECIFIC  only on its listed variants (none listed = applies to nothing)
 *
 * Allowance:
 *   PERCENTAGE                      % of the unit price, on each line in scope
 *   FIXED_AMOUNT, variants listed   Rs off each unit of those variants
 *   FIXED_AMOUNT, no variants       Rs off the whole bill, once
 *
 * Scope is the promotion's variant list (empty = every product). One
 * promotion per line (the biggest) and one on the bill. A line allowance never
 * goes below cost (unless the product allows it) or below zero; the bill
 * allowance never exceeds the margin left after the line discounts. Return
 * lines get nothing.
 */

/** Gross value of the selling lines, before any discount. */
export function promotionGross(lines: SaleLine[]): number {
    return sellingLinesOnly(lines).reduce((sum, l) => round2(sum + round2(round2(l.unitPrice) * l.qty)), 0);
}

export const isBillPromotion = (p: PromotionSnapshot): boolean =>
    p.discountType === "FIXED_AMOUNT" && p.variantIds.length === 0;

export function isPromotionEligible(
    p: PromotionSnapshot,
    ctx: { gross: number; isRepeatCustomer: boolean }
): boolean {
    if (!(Number(p.discountValue) > 0)) return false;
    switch (p.conditionType) {
        case "ALL_CUSTOMERS":
            return true;
        case "MINIMUM_PURCHASE":
            return ctx.gross >= (Number(p.minPurchaseAmount) || 0);
        case "REPEAT_CUSTOMERS":
            return ctx.isRepeatCustomer;
        case "PRODUCT_SPECIFIC":
            return p.variantIds.length > 0;
        default:
            return false;
    }
}

/** Does this (line-level) promotion cover the variant? */
export const promotionCoversVariant = (p: PromotionSnapshot, variantId: number): boolean =>
    !isBillPromotion(p) && (p.variantIds.length === 0 || p.variantIds.includes(variantId));

/** Per-unit amount a line promotion takes off, before any cap. */
export function promotionUnitAmount(p: PromotionSnapshot, unitPrice: number): number {
    if (p.discountType === "PERCENTAGE") {
        return round2((round2(unitPrice) * Math.min(Number(p.discountValue), 100)) / 100);
    }
    return round2(Number(p.discountValue));
}

export interface LineAllowance {
    promotionId: number;
    /** Most the promotion may take off one unit. */
    perUnit: number;
}

/**
 * What each promotion allows on this cart. `lines` are as posted — their
 * discounts already include any promotion the till applied.
 */
export function promotionAllowances(args: {
    lines: SaleLine[];
    variantMap: VariantMap;
    promotions: PromotionSnapshot[];
    isRepeatCustomer: boolean;
}): { lines: (LineAllowance | null)[]; bill: BillPromotion | null } {
    const gross = promotionGross(args.lines);
    const eligible = args.promotions.filter((p) =>
        isPromotionEligible(p, { gross, isRepeatCustomer: args.isRepeatCustomer })
    );

    const lines = args.lines.map((line): LineAllowance | null => {
        if (line.isReturn || eligible.length === 0) return null;
        const variant = args.variantMap.get(line.variantId);
        if (!variant) return null;

        const price = round2(line.unitPrice);
        const room = Math.max(0, round2(variant.product.saleBelowCost ? price : price - variantUnitCost(variant)));
        if (room <= 0) return null;

        let best: LineAllowance | null = null;
        for (const p of eligible) {
            if (!promotionCoversVariant(p, line.variantId)) continue;
            const perUnit = round2(Math.min(promotionUnitAmount(p, price), room));
            if (perUnit > 0 && (!best || perUnit > best.perUnit)) best = { promotionId: p.id, perUnit };
        }
        return best;
    });

    // Bill: the margin left after the line discounts as posted.
    const netSubtotal = sellingLinesOnly(args.lines).reduce(
        (sum, l) => round2(sum + round2((round2(l.unitPrice) - round2(l.discount)) * l.qty)),
        0
    );
    const marginLimit = maxInvoiceDiscount(args.lines, args.variantMap);
    const billRoom = Math.max(0, round2(Math.min(netSubtotal, marginLimit ?? Number.POSITIVE_INFINITY)));

    let bill: BillPromotion | null = null;
    if (billRoom > 0) {
        for (const p of eligible) {
            if (!isBillPromotion(p)) continue;
            const amount = round2(Math.min(Number(p.discountValue), billRoom));
            if (amount > 0 && (!bill || amount > bill.amount)) bill = { promotionId: p.id, name: p.name, amount };
        }
    }

    return { lines, bill };
}

/**
 * Split the posted discounts into their promotional and manual parts.
 *
 * Returns the lines tagged with promotionId / promotionDiscount (the part of
 * each line discount the promotion covers), the bill promotion actually used,
 * and the cashier's own share — the lines and invoice discount with the
 * promotional part taken out, for the cashier-limit check.
 */
export function recognisePromotions(args: {
    lines: SaleLine[];
    variantMap: VariantMap;
    promotions: PromotionSnapshot[];
    isRepeatCustomer: boolean;
    invoiceDiscount: number;
}): {
    lines: SaleLine[];
    billPromotion: BillPromotion | null;
    cashierLines: SaleLine[];
    cashierInvoiceDiscount: number;
} {
    const allowance = promotionAllowances(args);

    const lines = args.lines.map((line, i): SaleLine => {
        const a = allowance.lines[i];
        const covered = a ? round2(Math.min(a.perUnit, Math.max(0, round2(line.discount)))) : 0;
        return covered > 0
            ? { ...line, promotionId: a!.promotionId, promotionDiscount: covered }
            : { ...line, promotionId: null, promotionDiscount: 0 };
    });

    const invoiceDiscount = round2(Number(args.invoiceDiscount) || 0);
    const billCovered = allowance.bill ? round2(Math.min(allowance.bill.amount, Math.max(0, invoiceDiscount))) : 0;
    const billPromotion = billCovered > 0 && allowance.bill ? { ...allowance.bill, amount: billCovered } : null;

    return {
        lines,
        billPromotion,
        cashierLines: lines.map((l) => ({ ...l, discount: round2(l.discount - (l.promotionDiscount ?? 0)) })),
        cashierInvoiceDiscount: round2(invoiceDiscount - billCovered),
    };
}
