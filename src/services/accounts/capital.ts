/**
 * OWNER'S CAPITAL — cash the owner puts into, or takes out of, the business.
 *
 * Before this existed the only way to add money was an account's opening
 * balance or a "transfer" out of an EQUITY account. A transfer moves money
 * between two of the business's own accounts, so it made the owner's money
 * look like it was spent from somewhere: the equity account fell to zero and
 * the investment vanished from the books.
 *
 * A capital entry has one side only — a cash or bank (ASSET) account:
 *   INVESTMENT  → cash comes in   (+amount)
 *   WITHDRAWAL  → cash goes out   (−amount)   (owner's drawings)
 * The amount is always stored positive; the direction lives in `type`.
 */

export type CapitalType = "INVESTMENT" | "WITHDRAWAL";

export class CapitalValidationError extends Error {}

export interface CapitalInput {
    accountId: number;
    type: CapitalType;
    amount: number;
    note: string | null;
    date: Date;
}

/** Signed effect on the account's balance. */
export function capitalCashEffect(type: CapitalType | string, amount: number): number {
    return type === "WITHDRAWAL" ? -Math.abs(amount) : Math.abs(amount);
}

/**
 * Validate a request body. A YYYY-MM-DD date keeps the current time of day, so
 * same-day entries stay in the order they were made (same as customer payments).
 */
export function parseCapitalInput(body: Record<string, unknown>, now = new Date()): CapitalInput {
    const accountId = Number(body.accountId);
    if (!Number.isInteger(accountId) || accountId <= 0) throw new CapitalValidationError("Choose the cash or bank account");

    const type = body.type === "WITHDRAWAL" ? "WITHDRAWAL" : body.type === "INVESTMENT" || body.type == null ? "INVESTMENT" : null;
    if (!type) throw new CapitalValidationError("type must be INVESTMENT or WITHDRAWAL");

    const raw = typeof body.amount === "string" ? Number(body.amount.trim()) : Number(body.amount);
    if (!Number.isFinite(raw) || raw <= 0) throw new CapitalValidationError("Amount must be greater than 0");
    const amount = Math.round(raw * 100) / 100;

    let date = now;
    if (body.date) {
        const d = new Date(String(body.date));
        if (Number.isNaN(d.getTime())) throw new CapitalValidationError("Invalid date");
        if (typeof body.date === "string" && body.date.length === 10) {
            d.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
        }
        if (d.getTime() > now.getTime() + 60_000) throw new CapitalValidationError("Date cannot be in the future");
        date = d;
    }

    const note = body.note != null && String(body.note).trim() ? String(body.note).trim() : null;
    return { accountId, type, amount, note, date };
}

/** Plain description for statements and reports. */
export function describeCapital(type: CapitalType | string, note?: string | null): string {
    const base = type === "WITHDRAWAL" ? "Owner's withdrawal (drawings)" : "Owner's capital invested";
    return note ? `${base} — ${note}` : base;
}
