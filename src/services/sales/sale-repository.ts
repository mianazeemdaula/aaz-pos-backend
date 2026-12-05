import { prisma } from "../../prisma/prisma";
import type { ParentSaleSnapshot, PromotionSnapshot, SaleLine, SalePlan, VariantMap, VariantSnapshot } from "./types";
import { activePromotionWhere } from "../../utils/promotion-dates";
import { badRequest } from "./errors";
import { couponRejection, type CouponSnapshot } from "./coupons";
import { uniqueVariantIds } from "./sale-lines";
import { ledgerPosting, stockPostings } from "./sale-postings";
import { resolveCashierPolicy, UNRESTRICTED, type CashierPolicy } from "./cashier-policy";
import { loadUserSettings } from "../auth/permission-store";

/** Load the variants referenced by the cart. Throws if any is missing. */
export async function loadVariants(lines: SaleLine[]): Promise<VariantMap> {
    const ids = uniqueVariantIds(lines);
    const variants = await prisma.productVariant.findMany({
        where: { id: { in: ids } },
        include: { product: true },
    });

    if (variants.length !== ids.length) throw badRequest("One or more variants not found");

    return new Map<number, VariantSnapshot>(
        variants.map((v: any) => [
            v.id,
            {
                id: v.id,
                productId: v.productId,
                price: v.price,
                retail: v.retail,
                wholesale: v.wholesale,
                factor: v.factor,
                product: {
                    id: v.product.id,
                    name: v.product.name,
                    avgCostPrice: v.product.avgCostPrice ?? 0,
                    saleBelowCost: v.product.saleBelowCost,
                    isService: v.product.isService ?? false,
                },
            },
        ])
    );
}

/** Load the original invoice a return is booked against, in the shape the return rules expect. */
export async function loadParentSale(parentSaleId: number): Promise<ParentSaleSnapshot | null> {
    const sale = await prisma.sale.findUnique({
        where: { id: parentSaleId },
        include: {
            items: { include: { variant: { include: { product: true } } } },
            returns: { include: { items: true } },
        },
    });
    if (!sale) return null;

    return {
        id: sale.id,
        totalAmount: sale.totalAmount,
        items: sale.items.map((i: any) => ({
            variantId: i.variantId,
            quantity: i.quantity,
            variant: { product: { name: i.variant.product.name } },
        })),
        returns: sale.returns.map((r: any) => ({
            items: r.items.map((ri: any) => ({ variantId: ri.variantId, quantity: ri.quantity })),
        })),
    };
}

const saleInclude = {
    items: true,
    payments: { include: { account: true } },
    customer: true,
    user: { select: { id: true, name: true, username: true } },
} as const;

/**
 * Write the prepared transaction: the sale row, its items and payments, the
 * stock movements and the customer ledger entry — all in one DB transaction.
 * Shared by the create-sale and return-sale services; the plan already encodes
 * every difference between them.
 */
export async function persistSalePlan(plan: SalePlan) {
    return prisma.$transaction(async (tx) => {
        if (plan.coupon) {
            // Lock the coupon so two tills cannot both take its last use.
            await tx.$queryRaw`SELECT id FROM coupons WHERE id = ${plan.coupon.couponId} FOR UPDATE`;
            const coupon = await tx.coupon.findUnique({ where: { id: plan.coupon.couponId } });
            if (!coupon) throw badRequest(`Coupon ${plan.coupon.code} not found`);
            const [total, byCustomer] = await Promise.all([
                tx.sale.count({ where: { couponId: coupon.id } }),
                plan.customerId
                    ? tx.sale.count({ where: { couponId: coupon.id, customerId: plan.customerId } })
                    : Promise.resolve(0),
            ]);
            const rejection = couponRejection(coupon, {
                now: new Date(),
                customerId: plan.customerId,
                usage: { total, byCustomer },
            });
            if (rejection) throw badRequest(rejection);
        }

        const sale = await tx.sale.create({
            data: {
                customerId: plan.customerId,
                userId: plan.userId,
                totalAmount: plan.totals.totalAmount,
                paidAmount: plan.totals.netPaidAmount,
                taxAmount: plan.taxAmount,
                discount: plan.discount,
                promotionId: plan.billPromotion?.promotionId ?? null,
                promotionDiscount: plan.billPromotion?.amount ?? 0,
                couponId: plan.coupon?.couponId ?? null,
                couponDiscount: plan.coupon?.amount ?? 0,
                changeAmount: plan.totals.changeAmount,
                note: plan.note,
                parentSaleId: plan.parentSaleId,
                items: { create: plan.items },
                payments: { create: plan.totals.payments },
            },
            include: saleInclude,
        });

        for (const posting of stockPostings(plan)) {
            // Decrementing by a negative qty puts the stock back.
            await tx.product.update({
                where: { id: posting.productId },
                data: { totalStock: { decrement: posting.decrementBy } },
            });

            await tx.stockMovement.create({
                data: {
                    productId: posting.productId,
                    type: posting.type,
                    quantity: posting.quantity, // positive for returns, negative for sales
                    reference: `${posting.referencePrefix}-${sale.id}`,
                    referenceId: sale.id,
                },
            });
        }

        const ledger = ledgerPosting(plan, sale.id);
        if (ledger) {
            await tx.customerLedger.create({
                data: {
                    customerId: ledger.customerId,
                    type: ledger.type,
                    amount: ledger.amount,
                    debit: ledger.debit,
                    credit: ledger.credit,
                    referenceId: sale.id,
                    reference: ledger.reference,
                    note: ledger.note,
                },
            });
        }

        return sale;
    });
}

/** Promotions running at `now`, in the shape the promotion engine needs. */
export async function loadActivePromotions(now: Date): Promise<PromotionSnapshot[]> {
    const rows = await prisma.promotion.findMany({
        where: activePromotionWhere(now),
        include: { promotionItems: { select: { variantId: true } } },
    });
    return rows.map((p) => ({
        id: p.id,
        name: p.name,
        discountType: p.discountType,
        discountValue: p.discountValue,
        conditionType: p.conditionType,
        minPurchaseAmount: p.minPurchaseAmount,
        variantIds: p.promotionItems.map((i) => i.variantId),
    }));
}

/** The coupon with this (normalised) code, or null. */
export async function loadCouponByCode(code: string): Promise<CouponSnapshot | null> {
    return prisma.coupon.findUnique({ where: { code } });
}

/** Has this customer bought before? Unlocks REPEAT_CUSTOMERS promotions. */
export async function loadIsRepeatCustomer(customerId: number): Promise<boolean> {
    const prior = await prisma.sale.findFirst({
        where: { customerId, parentSaleId: null, totalAmount: { gt: 0 } },
        select: { id: true },
    });
    return prior !== null;
}

/** Global app settings — the un-prefixed rows in the settings table. */
export async function loadAppSettings(): Promise<Record<string, unknown>> {
    const rows = await prisma.setting.findMany({ where: { key: { not: { startsWith: "user." } } } });

    const map: Record<string, unknown> = {};
    for (const row of rows) {
        if (row.type === "boolean") map[row.key] = row.value === "true";
        else if (row.type === "number") map[row.key] = Number(row.value);
        else map[row.key] = row.value;
    }
    return map;
}

/**
 * The till limits for the user posting a sale: the global rules, any per-user
 * override, and their live role. Falls back to unrestricted if settings cannot
 * be read — a settings outage must never stop a shop selling.
 */
export async function loadCashierPolicy(userId: number | null): Promise<CashierPolicy> {
    if (userId == null) return UNRESTRICTED;

    try {
        const [appSettings, userSettings, user] = await Promise.all([
            loadAppSettings(),
            loadUserSettings(userId),
            prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
        ]);
        return resolveCashierPolicy({ role: user?.role, appSettings, userSettings });
    } catch (err) {
        console.error("Failed to load cashier policy, allowing the sale:", err);
        return UNRESTRICTED;
    }
}
