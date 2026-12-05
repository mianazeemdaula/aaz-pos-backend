/**
 * Promotion dates are whole days.
 *
 * The promotion form sends "YYYY-MM-DD", which is stored as UTC midnight. The
 * old check (`endDate >= now`) therefore ended a promotion at 05:00 Pakistan
 * time on its last day, and one created for today never showed as active.
 * A promotion is running on the shop's calendar day D when it starts on or
 * before D and ends on or after D.
 */

/** The shop's (server-local) calendar day, as the UTC-midnight value the DB stores. */
export function promotionDay(now: Date): Date {
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/** Prisma `where` for promotions running at `now`. */
export function activePromotionWhere(now: Date) {
    const day = promotionDay(now);
    const nextDay = new Date(day.getTime() + 24 * 60 * 60 * 1000);
    return {
        active: true,
        startDate: { lt: nextDay },
        endDate: { gte: day },
    };
}
