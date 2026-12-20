/**
 * Repeat-customer rewards, free of Prisma so the rules can be tested.
 *
 * Progress is never stored: it is counted from the customer's sales, so a
 * deleted sale or a return lowers it by itself. A reward is a normal coupon
 * locked to the customer, coded LOY-<customerId>-<milestone>; the unique code
 * is what stops the same milestone being rewarded twice.
 */

import { promotionDay } from "../../utils/promotion-dates";

const DAY_MS = 86_400_000;

export type LoyaltyMode = "VISITS" | "SPEND";
export type LoyaltyRewardType = "PERCENTAGE" | "FIXED_AMOUNT" | "GIFT";

export interface LoyaltyRules {
    enabled: boolean;
    /** VISITS: every N bills. SPEND: every Rs. N spent. */
    mode: LoyaltyMode;
    every: number;
    rewardType: LoyaltyRewardType;
    /** % or Rs. off; ignored for GIFT */
    rewardValue: number;
    /** Cap for a percentage reward */
    maxDiscount: number | null;
    giftVariantId: number | null;
    giftQty: number;
    /** Smallest bill the reward can be used on */
    minPurchase: number | null;
    /** Days the reward stays valid after it is earned */
    validDays: number;
}

export const DEFAULT_LOYALTY: LoyaltyRules = {
    enabled: false,
    mode: "VISITS",
    every: 5,
    rewardType: "PERCENTAGE",
    rewardValue: 10,
    maxDiscount: null,
    giftVariantId: null,
    giftQty: 1,
    minPurchase: null,
    validDays: 30,
};

const posNum = (v: unknown): number | null => {
    const n = Number(v);
    return v !== null && v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : null;
};
const posInt = (v: unknown, fallback: number) => {
    const n = posNum(v);
    return n !== null && Number.isInteger(n) ? n : fallback;
};

/** Settings come from a JSON blob anyone with settings access can write: never trust its shape. */
export function parseLoyaltyRules(raw: unknown): LoyaltyRules {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const d = DEFAULT_LOYALTY;
    const rewardType = (["PERCENTAGE", "FIXED_AMOUNT", "GIFT"] as const).find((t) => t === r.rewardType) ?? d.rewardType;
    const rules: LoyaltyRules = {
        enabled: r.enabled === true,
        mode: r.mode === "SPEND" ? "SPEND" : "VISITS",
        every: posNum(r.every) ?? d.every,
        rewardType,
        rewardValue: r.rewardValue === undefined ? d.rewardValue : posNum(r.rewardValue) ?? 0,
        maxDiscount: posNum(r.maxDiscount),
        giftVariantId: posInt(r.giftVariantId, 0) || null,
        giftQty: posInt(r.giftQty, 1),
        minPurchase: posNum(r.minPurchase),
        validDays: posInt(r.validDays, d.validDays),
    };
    if (rules.mode === "VISITS") rules.every = Math.max(1, Math.round(rules.every));
    if (rules.rewardType === "PERCENTAGE") rules.rewardValue = Math.min(100, rules.rewardValue);
    // A reward with nothing in it is not a reward: keep the program off.
    if (rules.rewardType === "GIFT" ? !rules.giftVariantId : rules.rewardValue <= 0) rules.enabled = false;
    return rules;
}

export interface LoyaltyStats {
    /** Bills with a positive total */
    visits: number;
    /** Net amount over all bills, returns included */
    spend: number;
}

export interface LoyaltyProgress {
    /** Visits or Rs. counted toward rewards */
    progress: number;
    /** Milestones the customer has reached so far */
    reached: number;
    /** Milestone to reward now, or null when nothing new is due */
    due: number | null;
    /** Visits or Rs. still needed for the next reward */
    toNext: number;
}

export function loyaltyProgress(rules: LoyaltyRules, stats: LoyaltyStats, lastRewarded: number): LoyaltyProgress {
    const progress = rules.mode === "VISITS" ? stats.visits : Math.max(0, stats.spend);
    const reached = Math.floor(progress / rules.every);
    // Returns can pull progress back below a milestone already rewarded; the next reward still waits for the one after it.
    const toNext = Math.round((rules.every * (Math.max(reached, lastRewarded) + 1) - progress) * 100) / 100;
    return { progress, reached, due: reached > lastRewarded ? reached : null, toNext };
}

export const loyaltyCodePrefix = (customerId: number) => `LOY-${customerId}-`;
export const loyaltyCode = (customerId: number, milestone: number) => `${loyaltyCodePrefix(customerId)}${milestone}`;

/** Highest milestone among a customer's reward codes (0 when none). */
export function lastRewardedMilestone(customerId: number, codes: string[]): number {
    const prefix = loyaltyCodePrefix(customerId);
    return codes.reduce((max, c) => {
        const n = c.startsWith(prefix) ? Number(c.slice(prefix.length)) : NaN;
        return Number.isInteger(n) && n > max ? n : max;
    }, 0);
}

/** "10% off", "Rs. 200 off", "free gift". */
export function rewardLabel(rules: LoyaltyRules, giftName?: string): string {
    if (rules.rewardType === "GIFT") return `free ${giftName ?? "gift"}${rules.giftQty > 1 ? ` x${rules.giftQty}` : ""}`;
    return rules.rewardType === "PERCENTAGE" ? `${rules.rewardValue}% off` : `Rs. ${rules.rewardValue} off`;
}

/** Progress in data form, so the receipt can word it in English or Urdu. */
export interface LoyaltyNext {
    mode: LoyaltyMode;
    toNext: number;
    rewardType: LoyaltyRewardType;
    rewardValue: number;
    giftName?: string;
    giftQty: number;
}

export const loyaltyNext = (rules: LoyaltyRules, toNext: number, giftName?: string): LoyaltyNext => ({
    mode: rules.mode, toNext, rewardType: rules.rewardType, rewardValue: rules.rewardValue, giftName, giftQty: rules.giftQty,
});

/** "2 more visits" / "Rs. 1,500 more" */
export function toNextLabel(rules: LoyaltyRules, toNext: number): string {
    return rules.mode === "VISITS"
        ? `${toNext} more visit${toNext === 1 ? "" : "s"}`
        : `Rs. ${toNext.toLocaleString("en-PK")} more`;
}

/**
 * Coupon dates are whole shop days stored as UTC midnight, endDate inclusive (see promotion-dates).
 * Local midnight here would print "valid till" a day later than the till accepts it.
 */
const lastValidDay = (start: Date, validDays: number) => new Date(start.getTime() + (validDays - 1) * DAY_MS);

/** USED once a sale has it; EXPIRED from the day after its last valid day. */
export function rewardStatus(salesCount: number, endDate: Date, now: Date): "USED" | "EXPIRED" | "ACTIVE" {
    return salesCount > 0 ? "USED" : endDate < promotionDay(now) ? "EXPIRED" : "ACTIVE";
}

/** The coupon row for a reward: valid for validDays shop days, today included. */
export function rewardCoupon(rules: LoyaltyRules, customerId: number, milestone: number, now: Date, giftName?: string) {
    const start = promotionDay(now);
    const end = lastValidDay(start, rules.validDays);
    const gift = rules.rewardType === "GIFT";
    return {
        code: loyaltyCode(customerId, milestone),
        description: `Loyalty reward: ${rewardLabel(rules, giftName)}`,
        discountType: rules.rewardType === "PERCENTAGE" ? ("PERCENTAGE" as const) : ("FIXED_AMOUNT" as const),
        discountValue: gift ? 0 : rules.rewardValue,
        maxDiscount: rules.rewardType === "PERCENTAGE" ? rules.maxDiscount : null,
        minPurchaseAmount: rules.minPurchase,
        startDate: start,
        endDate: end,
        usageLimit: 1,
        perCustomerLimit: 1,
        customerId,
        giftVariantId: gift ? rules.giftVariantId : null,
        giftQty: rules.giftQty,
    };
}
