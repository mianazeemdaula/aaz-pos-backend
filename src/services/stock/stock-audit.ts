/**
 * Stock audit (physical count) maths, kept free of Prisma so it can be tested.
 *
 * Variance is counted − systemQty (the snapshot taken when the audit started)
 * and is applied as a delta to live stock. That way a sale rung up while the
 * shelf was being counted is neither lost nor double counted.
 */

export interface AuditLine {
    productId: number;
    systemQty: number;
    countedQty: number | null;
    unitCost: number;
}

export interface AuditPosting {
    productId: number;
    variance: number;
    value: number;
}

/** The stock movements a completed audit must post. Uncounted and matching lines post nothing. */
export function auditPostings(lines: AuditLine[]): AuditPosting[] {
    return lines
        .filter((l) => l.countedQty !== null && l.countedQty !== l.systemQty)
        .map((l) => {
            const variance = (l.countedQty as number) - l.systemQty;
            return { productId: l.productId, variance, value: variance * l.unitCost };
        });
}

export function auditSummary(lines: AuditLine[]) {
    const postings = auditPostings(lines);
    return {
        totalItems: lines.length,
        countedItems: lines.filter((l) => l.countedQty !== null).length,
        varianceItems: postings.length,
        netVarianceQty: postings.reduce((s, p) => s + p.variance, 0),
        netVarianceValue: postings.reduce((s, p) => s + p.value, 0),
    };
}

export const auditReference = (id: number) => `AUD-${String(id).padStart(4, "0")}`;

/** Validates one counted quantity from the client: a whole number ≥ 0, or null to clear it. */
export function parseCount(v: unknown): number | null | undefined {
    if (v === null) return null;
    return Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined;
}
