/**
 * Pure helpers for the AI-agent endpoints. No database access here so the rules
 * can be unit tested.
 */

/** Rupees (float, as stored) → paisa (integer, as the agent expects). */
export const toMinor = (v: unknown): number => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

/** Same rule as reports/helpers safeAvgCost, kept local so this module stays pure. */
export function trustedCost(avgCostPrice: number, fallbackPrice: number): number {
    if (avgCostPrice > 0 && Number.isFinite(avgCostPrice) && avgCostPrice < 1e9) return avgCostPrice;
    const f = fallbackPrice * 0.95;
    return f > 0 ? f : 0;
}

/**
 * Target stock after reordering: enough for `coverDays` of recent sales, and at
 * least twice the reorder level.
 */
export function parLevel(reorderLevel: number, soldQty: number, windowDays: number, coverDays: number): number {
    const velocity = windowDays > 0 ? soldQty / windowDays : 0;
    return Math.max(reorderLevel * 2, Math.ceil(velocity * coverDays), reorderLevel + 1);
}

export interface VariantLike {
    id: number;
    factor: number;
    isDefault: boolean;
}

/** The variant purchases are entered in: the base unit if there is one. */
export function purchaseVariant<T extends VariantLike>(variants: T[]): T | undefined {
    return (
        variants.find((v) => (v.factor || 1) === 1 && v.isDefault) ??
        variants.find((v) => (v.factor || 1) === 1) ??
        variants.find((v) => v.isDefault) ??
        variants[0]
    );
}

/** YYYY-MM-DD → local-midnight Date range [start, endExclusive), like the dashboard. */
export function parseRange(from: unknown, to: unknown): { start: Date; end: Date } | null {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    if (typeof from !== "string" || typeof to !== "string" || !re.test(from) || !re.test(to) || from > to) return null;
    const [fy, fm, fd] = from.split("-").map(Number);
    const [ty, tm, td] = to.split("-").map(Number);
    const start = new Date(fy, fm - 1, fd);
    const end = new Date(ty, tm - 1, td + 1);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
    return { start, end };
}

export interface DraftLineInput {
    productId: string;
    quantity: number;
}

/** Validates a purchase-order body; returns an error message or the clean lines. */
export function validateDraftInput(body: any): { supplierId: number; lines: { productId: number; quantity: number }[] } | string {
    const supplierId = Number(body?.supplierId);
    if (!Number.isInteger(supplierId) || supplierId <= 0) return "supplierId is required";
    if (!Array.isArray(body?.lines) || body.lines.length === 0) return "lines are required";
    if (body.lines.length > 200) return "too many lines";
    const seen = new Set<number>();
    const lines: { productId: number; quantity: number }[] = [];
    for (const l of body.lines) {
        const productId = Number(l?.productId);
        const quantity = Number(l?.quantity);
        if (!Number.isInteger(productId) || productId <= 0) return "invalid productId";
        if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 100_000) return `invalid quantity for product ${productId}`;
        if (seen.has(productId)) return `duplicate product ${productId}`;
        seen.add(productId);
        lines.push({ productId, quantity });
    }
    return { supplierId, lines };
}
