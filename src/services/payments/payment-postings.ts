/**
 * Single source of truth for standalone customer / supplier payments and refunds.
 *
 * Ledger convention (both parties): balance = Σdebit − Σcredit.
 *   Customer: balance > 0 → customer owes us.   Supplier: balance > 0 → we owe supplier.
 *
 *   Customer RECEIVED (payment in)   → credit  (receivable ↓)  account cash +
 *   Customer SENT     (refund out)   → debit   (receivable ↑)  account cash −
 *   Supplier SENT     (payment out)  → credit  (payable ↓)     account cash −
 *   Supplier RECEIVED (refund in)    → debit   (payable ↑)     account cash +
 *
 * The amount is always stored positive; the direction lives in `type`.
 */

export type PaymentParty = "customer" | "supplier";
export type PaymentType = "RECEIVED" | "SENT";

export interface PaymentPosting {
    amount: number;
    type: PaymentType;
    debit: number;
    credit: number;
    /** Ledger entry type. Supplier enum has no REFUND, so supplier refunds stay PAYMENT. */
    ledgerType: "PAYMENT" | "REFUND";
    isRefund: boolean;
}

export class PaymentValidationError extends Error {}

/** The default direction for each party when no/unknown type is sent. */
export function normalizePaymentType(party: PaymentParty, type: unknown): PaymentType {
    if (party === "customer") return type === "SENT" ? "SENT" : "RECEIVED";
    return type === "RECEIVED" ? "RECEIVED" : "SENT";
}

export function isRefund(party: PaymentParty, type: PaymentType): boolean {
    return party === "customer" ? type === "SENT" : type === "RECEIVED";
}

/** Validates the request amount; a refund must be chosen via `type`, never a minus sign. */
export function parsePaymentAmount(raw: unknown): number {
    const amount = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
        throw new PaymentValidationError(
            "amount must be a positive number (choose the refund direction with type)"
        );
    }
    return Math.round(amount * 100) / 100;
}

export function buildPaymentPosting(party: PaymentParty, rawAmount: unknown, rawType: unknown): PaymentPosting {
    const amount = parsePaymentAmount(rawAmount);
    const type = normalizePaymentType(party, rawType);
    const refund = isRefund(party, type);
    return {
        amount,
        type,
        // A refund always pushes the party balance back up (debit); a payment brings it down (credit).
        debit: refund ? amount : 0,
        credit: refund ? 0 : amount,
        ledgerType: party === "customer" && refund ? "REFUND" : "PAYMENT",
        isRefund: refund,
    };
}

/** Signed effect on the business's cash/bank account: + money in, − money out. */
export function paymentCashEffect(type: PaymentType | string, amount: number): number {
    // For both parties RECEIVED means money came into our account, SENT means it went out.
    return type === "RECEIVED" ? Math.abs(amount) : -Math.abs(amount);
}

/** Signed effect on the party's ledger balance (debit − credit). */
export function paymentBalanceEffect(party: PaymentParty, type: PaymentType | string, amount: number): number {
    return isRefund(party, type as PaymentType) ? Math.abs(amount) : -Math.abs(amount);
}

/**
 * Net total of a list of payments in the "normal" direction for that party:
 * customer → received minus refunds paid out; supplier → paid minus refunds received.
 */
export function netPaymentTotal(
    party: PaymentParty,
    payments: ReadonlyArray<{ amount: number; type: PaymentType | string }>
): number {
    return payments.reduce(
        (sum, p) => sum + (isRefund(party, p.type as PaymentType) ? -Math.abs(p.amount) : Math.abs(p.amount)),
        0
    );
}

/** Signed amount for display in a list: refunds negative. */
export function signedPaymentAmount(party: PaymentParty, p: { amount: number; type: PaymentType | string }): number {
    return isRefund(party, p.type as PaymentType) ? -Math.abs(p.amount) : Math.abs(p.amount);
}
