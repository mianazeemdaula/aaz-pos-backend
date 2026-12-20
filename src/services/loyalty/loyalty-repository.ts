import { prisma } from "../../prisma/prisma";
import { readSettings } from "../../controllers/settings.controller";
import {
    lastRewardedMilestone, loyaltyCodePrefix, loyaltyNext, loyaltyProgress, parseLoyaltyRules, rewardCoupon, rewardLabel, rewardStatus, toNextLabel,
} from "./loyalty";

export const loadLoyaltyRules = () => parseLoyaltyRules(readSettings().loyalty);

const giftSelect = { select: { name: true, product: { select: { name: true } } } } as const;
const giftNameOf = (v: { name: string; product: { name: string } } | null | undefined) =>
    v ? (v.name && v.name !== "Unit" ? `${v.product.name} (${v.name})` : v.product.name) : undefined;

async function giftName(variantId: number | null) {
    if (!variantId) return undefined;
    return giftNameOf(await prisma.productVariant.findUnique({ where: { id: variantId }, ...giftSelect }));
}

/** Visits, spend, progress and every reward this customer has had. */
export async function customerLoyalty(customerId: number) {
    const rules = loadLoyaltyRules();
    const [visits, spend, coupons] = await Promise.all([
        prisma.sale.count({ where: { customerId, totalAmount: { gt: 0 } } }),
        prisma.sale.aggregate({ where: { customerId }, _sum: { totalAmount: true }, _max: { createdAt: true } }),
        prisma.coupon.findMany({
            where: { code: { startsWith: loyaltyCodePrefix(customerId) } },
            orderBy: { createdAt: "desc" },
            select: { id: true, code: true, description: true, endDate: true, createdAt: true, _count: { select: { sales: true } } },
        }),
    ]);
    const stats = { visits, spend: spend._sum.totalAmount ?? 0 };
    const p = loyaltyProgress(rules, stats, lastRewardedMilestone(customerId, coupons.map((c) => c.code)));
    const now = new Date();
    const rewards = coupons.map((c) => ({
        code: c.code,
        description: c.description,
        earnedAt: c.createdAt,
        endDate: c.endDate,
        status: rewardStatus(c._count.sales, c.endDate, now),
    }));
    const gift = await giftName(rules.giftVariantId);
    const label = rewardLabel(rules, gift);
    return {
        enabled: rules.enabled,
        mode: rules.mode,
        every: rules.every,
        visits,
        spend: stats.spend,
        lastVisit: spend._max.createdAt,
        progress: p.progress,
        toNext: p.toNext,
        nextReward: label,
        progressText: `${toNextLabel(rules, p.toNext)} for ${label}`,
        next: loyaltyNext(rules, p.toNext, gift),
        rewards,
    };
}

/**
 * Issues the reward a customer has just earned, if any. Called after a sale is
 * saved; a failure here must never undo or fail the sale, so callers catch.
 */
export async function issueDueReward(customerId: number) {
    const rules = loadLoyaltyRules();
    if (!rules.enabled) return null;
    const [visits, spend, coupons] = await Promise.all([
        prisma.sale.count({ where: { customerId, totalAmount: { gt: 0 } } }),
        prisma.sale.aggregate({ where: { customerId }, _sum: { totalAmount: true } }),
        prisma.coupon.findMany({ where: { code: { startsWith: loyaltyCodePrefix(customerId) } }, select: { code: true } }),
    ]);
    const p = loyaltyProgress(rules, { visits, spend: spend._sum.totalAmount ?? 0 }, lastRewardedMilestone(customerId, coupons.map((c) => c.code)));
    const gift = await giftName(rules.giftVariantId);
    const label = rewardLabel(rules, gift);
    let reward = null;
    if (p.due !== null) {
        try {
            const c = await prisma.coupon.create({ data: rewardCoupon(rules, customerId, p.due, new Date(), gift) });
            reward = { code: c.code, description: c.description, endDate: c.endDate };
        } catch (err: any) {
            if (err?.code !== "P2002") throw err; // another till issued this milestone a moment ago
        }
    }
    // After a reward the customer starts on the next one.
    const toNext = Math.round((reward ? rules.every * (p.due! + 1) - p.progress : p.toNext) * 100) / 100;
    return { reward, progressText: `${toNextLabel(rules, toNext)} for ${label}`, next: loyaltyNext(rules, toNext, gift) };
}

/** Rewards issued vs used, discount given, and how much of the period's sales came from repeat customers. */
export async function loyaltySummary(from: Date, to: Date) {
    const prefix = "LOY-";
    const [issued, used, discount, byCustomer] = await Promise.all([
        prisma.coupon.count({ where: { code: { startsWith: prefix }, createdAt: { gte: from, lte: to } } }),
        prisma.sale.count({ where: { coupon: { code: { startsWith: prefix } }, createdAt: { gte: from, lte: to } } }),
        prisma.sale.aggregate({ where: { coupon: { code: { startsWith: prefix } }, createdAt: { gte: from, lte: to } }, _sum: { couponDiscount: true } }),
        prisma.sale.groupBy({
            by: ["customerId"],
            where: { createdAt: { gte: from, lte: to }, totalAmount: { gt: 0 } },
            _count: { _all: true },
            _sum: { totalAmount: true },
        }),
    ]);
    const total = byCustomer.reduce((s, g) => s + (g._sum.totalAmount ?? 0), 0);
    const repeat = byCustomer.filter((g) => g.customerId !== null && g._count._all >= 2);
    const repeatSales = repeat.reduce((s, g) => s + (g._sum.totalAmount ?? 0), 0);
    return {
        rewardsIssued: issued,
        rewardsUsed: used,
        discountGiven: discount._sum.couponDiscount ?? 0,
        repeatCustomers: repeat.length,
        repeatSales,
        totalSales: total,
        repeatShare: total > 0 ? repeatSales / total : 0,
    };
}
