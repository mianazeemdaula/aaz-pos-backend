import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    DEFAULT_LOYALTY, lastRewardedMilestone, loyaltyCode, loyaltyProgress, parseLoyaltyRules, rewardCoupon, rewardStatus, toNextLabel,
    type LoyaltyRules,
} from "../loyalty";
import { couponRejection } from "../../sales/coupons";

const rules = (over: Partial<LoyaltyRules> = {}): LoyaltyRules => ({ ...DEFAULT_LOYALTY, enabled: true, ...over });

describe("parseLoyaltyRules", () => {
    it("falls back to defaults and stays off for junk", () => {
        assert.deepEqual(parseLoyaltyRules(undefined), DEFAULT_LOYALTY);
        assert.equal(parseLoyaltyRules("nope").enabled, false);
    });

    it("keeps the program off when the reward is empty", () => {
        assert.equal(parseLoyaltyRules({ enabled: true, rewardType: "PERCENTAGE", rewardValue: 0 }).enabled, false);
        assert.equal(parseLoyaltyRules({ enabled: true, rewardType: "GIFT" }).enabled, false);
        assert.equal(parseLoyaltyRules({ enabled: true, rewardType: "GIFT", giftVariantId: 7 }).enabled, true);
    });

    it("caps percentages at 100 and rounds visit counts", () => {
        const r = parseLoyaltyRules({ enabled: true, rewardValue: 150, every: 4.6 });
        assert.equal(r.rewardValue, 100);
        assert.equal(r.every, 5);
    });
});

describe("loyaltyProgress", () => {
    it("counts visits toward every Nth bill", () => {
        assert.deepEqual(loyaltyProgress(rules({ every: 5 }), { visits: 4, spend: 0 }, 0), { progress: 4, reached: 0, due: null, toNext: 1 });
        assert.deepEqual(loyaltyProgress(rules({ every: 5 }), { visits: 5, spend: 0 }, 0), { progress: 5, reached: 1, due: 1, toNext: 5 });
    });

    it("does not reward the same milestone twice", () => {
        assert.equal(loyaltyProgress(rules({ every: 5 }), { visits: 7, spend: 0 }, 1).due, null);
    });

    it("rewards only the latest milestone when a long history is switched on", () => {
        assert.equal(loyaltyProgress(rules({ every: 5 }), { visits: 23, spend: 0 }, 0).due, 4);
    });

    it("counts net spend, so returns pull progress back", () => {
        const r = rules({ mode: "SPEND", every: 10000 });
        assert.equal(loyaltyProgress(r, { visits: 3, spend: 12000 }, 0).due, 1);
        // Rewarded at 10,000, then a return dropped them to 9,000: next reward still at 20,000.
        assert.deepEqual(loyaltyProgress(r, { visits: 3, spend: 9000 }, 1), { progress: 9000, reached: 0, due: null, toNext: 11000 });
    });
});

describe("reward codes", () => {
    it("finds the last rewarded milestone for this customer only", () => {
        assert.equal(lastRewardedMilestone(4, ["LOY-4-1", "LOY-4-3", "LOY-42-9", "EID500"]), 3);
        assert.equal(lastRewardedMilestone(4, []), 0);
        assert.equal(loyaltyCode(4, 2), "LOY-4-2");
    });
});

describe("rewardCoupon", () => {
    const now = new Date(2026, 11, 18, 15, 0);

    it("locks a one-use coupon to the customer, valid from today for validDays", () => {
        const c = rewardCoupon(rules({ rewardValue: 10, maxDiscount: 500, validDays: 30 }), 9, 2, now);
        assert.equal(c.code, "LOY-9-2");
        assert.equal(c.customerId, 9);
        assert.equal(c.usageLimit, 1);
        assert.equal(c.discountType, "PERCENTAGE");
        assert.equal(c.maxDiscount, 500);
        // Whole shop days as UTC midnight, like every coupon: 18 Dec through 16 Jan is 30 days.
        assert.deepEqual(c.startDate, new Date(Date.UTC(2026, 11, 18)));
        assert.deepEqual(c.endDate, new Date(Date.UTC(2027, 0, 16)));
        assert.equal(couponRejection({ ...c, active: true, id: 1 } as any, { now: new Date(2027, 0, 16, 23, 0), customerId: 9 }), null);
        assert.match(couponRejection({ ...c, active: true, id: 1 } as any, { now: new Date(2027, 0, 17, 9, 0), customerId: 9 }) ?? "", /expired/);
    });

    it("shows the reward active through its last valid day, the same day the till stops taking it", () => {
        const end = new Date(Date.UTC(2027, 0, 16));
        assert.equal(rewardStatus(0, end, new Date(2027, 0, 16, 23, 0)), "ACTIVE");
        assert.equal(rewardStatus(0, end, new Date(2027, 0, 17, 9, 0)), "EXPIRED");
        assert.equal(rewardStatus(1, end, new Date(2027, 0, 17, 9, 0)), "USED");
    });

    it("gives a gift as a zero-value coupon carrying the item", () => {
        const c = rewardCoupon(rules({ rewardType: "GIFT", giftVariantId: 3, giftQty: 2 }), 9, 1, now, "Mug");
        assert.equal(c.discountValue, 0);
        assert.equal(c.giftVariantId, 3);
        assert.equal(c.description, "Loyalty reward: free Mug x2");
    });
});

it("labels what is left", () => {
    assert.equal(toNextLabel(rules(), 1), "1 more visit");
    assert.equal(toNextLabel(rules({ mode: "SPEND" }), 1500), "Rs. 1,500 more");
});
