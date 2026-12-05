/**
 * Human-readable text for ledger entries (customer / supplier / employee).
 *
 * `reference` is a short document code ("INV-42", "PO-11", "PMT-7") and `note`
 * is a full sentence that explains the entry on its own: what document it came
 * from, the amounts involved, how it moved the balance, and any note the user
 * typed. The ledger screens show `note`, so it must never be bare or empty.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const money = (n: number): string =>
    `Rs ${(Math.round(Math.abs(n) * 100) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Appends what the user typed, if anything. */
export function withUserNote(text: string, userNote?: string | null): string {
    const extra = userNote?.trim();
    return extra ? `${text} | Note: ${extra}` : text;
}

const accountLabel = (account?: { name: string; code?: string | null } | null) =>
    account ? (account.code ? `${account.name} (${account.code})` : account.name) : null;

export const monthLabel = (year: number, month: number) => `${MONTHS[month - 1] ?? month} ${year}`;

// ── Sales ───────────────────────────────────────────────────────────────

export type SaleKind = "SALE" | "RETURN" | "EXCHANGE";

export function saleKindOf(sale: { parentSaleId?: number | null; totalAmount: number }): SaleKind {
    if (!sale.parentSaleId) return "SALE";
    return sale.totalAmount < 0 ? "RETURN" : "EXCHANGE";
}

export function saleReference(kind: SaleKind, saleId: number): string {
    return kind === "RETURN" ? `RTN-${saleId}` : `INV-${saleId}`;
}

export interface SaleNoteInput {
    kind: SaleKind;
    saleId: number;
    parentSaleId?: number | null;
    totalAmount: number;
    paidAmount: number;
    itemCount?: number;
    userNote?: string | null;
}

export function saleLedgerNote(i: SaleNoteInput): string {
    const ref = saleReference(i.kind, i.saleId);
    const against = i.parentSaleId ? ` against INV-${i.parentSaleId}` : "";
    const items = i.itemCount ? ` (${plural(i.itemCount, "item")})` : "";
    const due = i.totalAmount - i.paidAmount;
    const effect = due > 0 ? `${money(due)} added to customer balance` : `${money(due)} credited to customer`;

    let body: string;
    if (i.kind === "RETURN") {
        body = `Sale return ${ref}${against}${items}: items returned worth ${money(i.totalAmount)}, refunded ${money(i.paidAmount)}, ${effect}`;
    } else if (i.kind === "EXCHANGE") {
        body = `Exchange ${ref}${against}${items}: net bill ${i.totalAmount < 0 ? "-" : ""}${money(i.totalAmount)}, paid ${money(i.paidAmount)}, ${effect}`;
    } else {
        body = `Sale ${ref}${items}: bill ${money(i.totalAmount)}, paid ${money(i.paidAmount)}, ${effect}`;
    }
    return withUserNote(body, i.userNote);
}

// ── Purchases ───────────────────────────────────────────────────────────

export function purchaseReference(p: { id: number; parentPurchaseId?: number | null; totalAmount: number }): string {
    return p.parentPurchaseId || p.totalAmount < 0 ? `PRTN-${p.id}` : `PO-${p.id}`;
}

export interface PurchaseNoteInput {
    purchaseId: number;
    parentPurchaseId?: number | null;
    invoiceNo?: string | null;
    totalAmount: number;
    paidAmount: number;
    itemCount?: number;
    userNote?: string | null;
    edited?: boolean;
}

export function purchaseLedgerNote(i: PurchaseNoteInput): string {
    const isReturn = !!i.parentPurchaseId || i.totalAmount < 0;
    const ref = purchaseReference({ id: i.purchaseId, parentPurchaseId: i.parentPurchaseId, totalAmount: i.totalAmount });
    const details = [
        i.invoiceNo ? `supplier inv #${i.invoiceNo}` : null,
        i.itemCount ? plural(i.itemCount, "item") : null,
    ].filter(Boolean);
    const meta = details.length ? ` (${details.join(", ")})` : "";
    const due = i.totalAmount - i.paidAmount;
    const effect = due > 0 ? `${money(due)} payable to supplier` : `${money(due)} credited by supplier`;

    const body = isReturn
        ? `Purchase return ${ref}${i.parentPurchaseId ? ` against PO-${i.parentPurchaseId}` : ""}${meta}: items returned worth ${money(i.totalAmount)}, refund received ${money(i.paidAmount)}, ${effect}`
        : `Purchase ${ref}${meta}: bill ${money(i.totalAmount)}, paid ${money(i.paidAmount)}, ${effect}`;
    return withUserNote(i.edited ? `${body} [edited]` : body, i.userNote);
}

// ── Standalone payments ─────────────────────────────────────────────────

export function paymentLedgerNote(i: {
    party: "customer" | "supplier";
    paymentId: number;
    amount: number;
    isRefund: boolean;
    account?: { name: string; code?: string | null } | null;
    userNote?: string | null;
}): string {
    const via = accountLabel(i.account);
    const viaText = via ? ` via ${via}` : "";
    const ref = `PMT-${i.paymentId}`;
    let body: string;
    if (i.party === "customer") {
        body = i.isRefund
            ? `Refund ${ref} of ${money(i.amount)} paid to customer${viaText}`
            : `Payment ${ref} of ${money(i.amount)} received from customer${viaText}`;
    } else {
        body = i.isRefund
            ? `Refund ${ref} of ${money(i.amount)} received from supplier${viaText}`
            : `Payment ${ref} of ${money(i.amount)} paid to supplier${viaText}`;
    }
    return withUserNote(body, i.userNote);
}

// ── Opening balances / manual entries ───────────────────────────────────

/** Customer: debit = they owe us. Supplier: debit = we owe them. */
export function openingBalanceNote(party: "customer" | "supplier", debit: number, credit: number): string {
    if (party === "customer") {
        return debit > 0
            ? `Opening balance: ${money(debit)} receivable from customer`
            : `Opening balance: ${money(credit)} advance held for customer`;
    }
    return debit > 0
        ? `Opening balance: ${money(debit)} payable to supplier`
        : `Opening balance: ${money(credit)} advance paid to supplier`;
}

const MANUAL_LABELS: Record<string, string> = {
    SALE: "Sale",
    PURCHASE: "Purchase",
    PAYMENT: "Payment",
    SALE_RETURN: "Sale return",
    PURCHASE_RETURN: "Purchase return",
    REFUND: "Refund",
    ADJUSTMENT_DR: "Debit adjustment",
    ADJUSTMENT_CR: "Credit adjustment",
    OPENING_BALANCE: "Opening balance",
};

export function manualEntryNote(type: string, debit: number, credit: number, reference?: string | null, userNote?: string | null): string {
    const label = MANUAL_LABELS[type] ?? type;
    const side = debit > 0 ? `debit ${money(debit)}` : `credit ${money(credit)}`;
    const ref = reference ? ` (${reference})` : "";
    return withUserNote(`Manual entry: ${label}${ref}, ${side}`, userNote);
}
