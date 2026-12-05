import { prepareCreateSale } from "./create-sale.service";
import { prepareExchange } from "./exchange-sale.service";
import { prepareReturnSale } from "./return-sale.service";
import {
    loadActivePromotions,
    loadCouponByCode,
    loadCashierPolicy,
    loadIsRepeatCustomer,
    loadParentSale,
    loadVariants,
    persistSalePlan,
} from "./sale-repository";
import { buildPrepareContext, parseLines, toNumberOrNull } from "./sale-request";
import { cartKind, classifyCart } from "./sale-lines";
import { badRequest, notFound } from "./errors";
import { normaliseCouponCode } from "./coupons";
import type { PrepareContext, SalePlan, SaleRequestInput } from "./types";

/**
 * Picks the module that owns this cart. Keeping the choice in one place is why
 * create / return / exchange can each stay small and single-purpose.
 */
export function prepareSalePlan(ctx: PrepareContext): SalePlan {
    const cart = classifyCart(ctx.lines);
    const kind = cartKind(cart);
    if (ctx.coupon && kind !== "SALE") throw badRequest("Coupons apply to sales only, not returns or exchanges");
    switch (kind) {
        case "RETURN":
            return prepareReturnSale(ctx);
        case "EXCHANGE":
            return prepareExchange(ctx);
        default:
            return prepareCreateSale(ctx);
    }
}

/**
 * Full pipeline: parse → load → validate (per cart kind) → persist.
 * The controller only translates HTTP in and out.
 */
export async function submitSale(input: SaleRequestInput, userId: number | null) {
    const lines = parseLines(input);
    const parentSaleId = toNumberOrNull(input.parentSaleId);

    const customerId = toNumberOrNull(input.customerId);
    const couponCode = normaliseCouponCode(input.couponCode);

    const coupon = couponCode ? await loadCouponByCode(couponCode) : null;
    if (couponCode && !coupon) throw badRequest(`Coupon ${couponCode} not found`);
    // A gift coupon's item is loaded with the cart so the sale can add it.
    const giftLine = coupon?.giftVariantId
        ? [{ variantId: coupon.giftVariantId, qty: 0, unitPrice: 0, discount: 0, isReturn: false }]
        : [];

    const [variantMap, parentSale, policy, promotions, isRepeatCustomer] = await Promise.all([
        loadVariants([...lines, ...giftLine]),
        parentSaleId ? loadParentSale(parentSaleId) : Promise.resolve(null),
        loadCashierPolicy(userId),
        loadActivePromotions(new Date()),
        customerId ? loadIsRepeatCustomer(customerId) : Promise.resolve(false),
    ]);

    if (parentSaleId && !parentSale) throw notFound("Original sale not found");

    const plan = prepareSalePlan(
        buildPrepareContext({ input, lines, variantMap, parentSale, userId, policy, promotions, isRepeatCustomer, coupon })
    );

    return persistSalePlan(plan);
}
