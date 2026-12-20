import type { Prisma } from "../../generated/client/client";

/**
 * Where a product (or some of its variants) is still referenced. A product can
 * only be deleted when nothing outside the product itself points at it:
 * its own variants and its OPENING / ADJUSTMENT stock rows go with it, but any
 * sale, purchase, package, promotion, booking or held cart keeps it alive,
 * because deleting it would break that record (or the money and stock behind it).
 */

/** Stock rows written by the product screen itself — removed along with the product. */
const OWN_MOVEMENT_TYPES = ["OPENING", "ADJUSTMENT", "STOCK_AUDIT"] as const;

export interface UsageItem {
    /** e.g. "sale invoices" */
    label: string;
    count: number;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Variant ids an item in a held cart refers to, whatever shape the JSON has. */
function heldItemsUse(data: unknown, variantIds: Set<number>, productId: number | null): boolean {
    const items = (data as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) return false;
    return items.some((raw) => {
        const item = raw as { variantId?: unknown; productId?: unknown };
        if (variantIds.has(Number(item.variantId))) return true;
        return productId !== null && Number(item.productId) === productId;
    });
}

/**
 * Count every record that references these variants (and, when `productId` is
 * given, the product itself). Runs inside the caller's transaction so the
 * check and the delete see the same data.
 */
export async function findProductUsage(
    tx: Prisma.TransactionClient,
    args: { productId: number | null; variantIds: number[] },
): Promise<UsageItem[]> {
    const { productId, variantIds } = args;
    const byVariant = { variantId: { in: variantIds } };

    const [sales, purchases, movements, packages, promotions, bookings, heldSales, heldPurchases] = await Promise.all([
        tx.saleItem.findMany({ where: byVariant, select: { saleId: true }, distinct: ["saleId"] }),
        productId !== null
            ? tx.purchaseItem.findMany({ where: { productId }, select: { purchaseId: true }, distinct: ["purchaseId"] })
            : Promise.resolve([]),
        productId !== null
            ? tx.stockMovement.count({ where: { productId, type: { notIn: [...OWN_MOVEMENT_TYPES] } } })
            : Promise.resolve(0),
        tx.packageItem.findMany({ where: byVariant, select: { packageId: true }, distinct: ["packageId"] }),
        tx.promotionItems.findMany({ where: byVariant, select: { promotionId: true }, distinct: ["promotionId"] }),
        tx.advanceBookingItems.findMany({ where: byVariant, select: { bookingId: true }, distinct: ["bookingId"] }),
        tx.heldSale.findMany({ where: { status: "HELD" }, select: { saleData: true } }),
        tx.heldPurchase.findMany({ where: { status: "HELD" }, select: { purchaseData: true } }),
    ]);

    const ids = new Set(variantIds);
    const heldSaleCount = heldSales.filter((h) => heldItemsUse(h.saleData, ids, null)).length;
    const heldPurchaseCount = heldPurchases.filter((h) => heldItemsUse(h.purchaseData, ids, productId)).length;

    const usage: UsageItem[] = [
        { label: plural(sales.length, "sale invoice", "sale invoices"), count: sales.length },
        { label: plural(purchases.length, "purchase", "purchases"), count: purchases.length },
        // Sale/purchase movements are already covered above; this catches any other kind.
        { label: plural(movements, "stock movement", "stock movements"), count: sales.length || purchases.length ? 0 : movements },
        { label: plural(packages.length, "package", "packages"), count: packages.length },
        { label: plural(promotions.length, "promotion", "promotions"), count: promotions.length },
        { label: plural(bookings.length, "advance booking", "advance bookings"), count: bookings.length },
        { label: plural(heldSaleCount, "held sale", "held sales"), count: heldSaleCount },
        { label: plural(heldPurchaseCount, "held purchase", "held purchases"), count: heldPurchaseCount },
    ];
    return usage.filter((u) => u.count > 0);
}

/** "used in 3 sale invoices and 1 purchase" */
export function describeUsage(usage: UsageItem[]): string {
    const labels = usage.map((u) => u.label);
    if (labels.length <= 1) return labels.join("");
    return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}
