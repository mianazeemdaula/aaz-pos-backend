import { Request, Response } from "express";
import dayjs from "dayjs";
import { prisma } from "../../prisma/prisma";

/** Today/this-month totals for one cashier's own sales, split into sales (>= 0) and returns (< 0). */
const ownTotals = (userId: number, gte: Date, lte?: Date) => {
    const createdAt = lte ? { gte, lte } : { gte };
    return Promise.all([
        prisma.sale.aggregate({ where: { userId, createdAt, totalAmount: { gte: 0 } }, _sum: { totalAmount: true, paidAmount: true }, _count: true }),
        prisma.sale.aggregate({ where: { userId, createdAt, totalAmount: { lt: 0 } }, _sum: { totalAmount: true, paidAmount: true }, _count: true }),
    ]);
};

/**
 * Dashboard for a cashier: only the sales this user rang up. Nothing here
 * reveals business-wide figures (profit, purchases, expenses, stock value).
 */
export const getCashierDashboardStats = async (req: Request, res: Response): Promise<void> => {
    const userId = req.user?.id;
    if (!userId) { res.status(401).json({ error: "Not authenticated" }); return; }
    try {
        const now = dayjs();
        const startOfToday = now.startOf("day").toDate();
        const startOfYesterday = now.subtract(1, "day").startOf("day").toDate();
        const endOfYesterday = now.subtract(1, "day").endOf("day").toDate();
        const startOfMonth = now.startOf("month").toDate();
        const startOf7DaysAgo = now.subtract(6, "day").startOf("day").toDate();

        const [
            [salesToday, returnsToday],
            [salesYesterday, returnsYesterday],
            [salesMonth, returnsMonth],
            paymentsToday, weekSales, recentSales, heldCount,
        ] = await Promise.all([
            ownTotals(userId, startOfToday),
            ownTotals(userId, startOfYesterday, endOfYesterday),
            ownTotals(userId, startOfMonth),
            prisma.salePayment.groupBy({
                by: ["accountId"],
                where: { sale: { userId, createdAt: { gte: startOfToday } } },
                _sum: { amount: true, changeAmount: true },
            }),
            // shortcut: buckets in JS — one cashier's 7 days is a few hundred rows at most.
            prisma.sale.findMany({
                where: { userId, createdAt: { gte: startOf7DaysAgo } },
                select: { createdAt: true, totalAmount: true },
            }),
            prisma.sale.findMany({
                where: { userId },
                orderBy: { createdAt: "desc" },
                take: 8,
                select: { id: true, createdAt: true, totalAmount: true, paidAmount: true, customer: { select: { name: true } } },
            }),
            prisma.heldSale.count({ where: { userId, status: "HELD" } }),
        ]);

        const accounts = paymentsToday.length
            ? await prisma.account.findMany({ where: { id: { in: paymentsToday.map(p => p.accountId) } }, select: { id: true, name: true } })
            : [];
        const accName = new Map(accounts.map(a => [a.id, a.name]));
        // Net of change handed back, as the cashier sales report counts it.
        const collections = paymentsToday
            .map(p => ({ account: accName.get(p.accountId) ?? "Unknown", amount: (p._sum.amount ?? 0) - (p._sum.changeAmount ?? 0) }))
            .sort((a, b) => b.amount - a.amount);

        const daily = new Map<string, { sales: number; salesCount: number }>();
        for (let i = 6; i >= 0; i--) daily.set(now.subtract(i, "day").format("YYYY-MM-DD"), { sales: 0, salesCount: 0 });
        for (const s of weekSales) {
            const d = daily.get(dayjs(s.createdAt).format("YYYY-MM-DD"));
            if (!d) continue;
            d.sales += s.totalAmount;
            if (s.totalAmount >= 0) d.salesCount++;
        }

        const net = (s: typeof salesToday, r: typeof returnsToday) => (s._sum.totalAmount ?? 0) + (r._sum.totalAmount ?? 0);
        const todayTotal = net(salesToday, returnsToday);
        const yesterdayTotal = net(salesYesterday, returnsYesterday);
        const monthTotal = net(salesMonth, returnsMonth);
        const growth = yesterdayTotal === 0 ? (todayTotal > 0 ? 100 : 0) : Math.round(((todayTotal - yesterdayTotal) / yesterdayTotal) * 1000) / 10;

        res.json({
            scope: "cashier",
            today: {
                salesTotal: todayTotal,
                salesCount: salesToday._count,
                returnsTotal: -(returnsToday._sum.totalAmount ?? 0),
                returnsCount: returnsToday._count,
                collected: collections.reduce((t, c) => t + c.amount, 0),
                vsYesterday: { salesTotal: yesterdayTotal, salesGrowth: growth },
            },
            thisMonth: {
                salesTotal: monthTotal,
                salesCount: salesMonth._count,
                avgBill: salesMonth._count ? (salesMonth._sum.totalAmount ?? 0) / salesMonth._count : 0,
            },
            collections,
            heldCount,
            daily: Array.from(daily, ([date, v]) => ({ date, ...v })),
            recentSales: recentSales.map(s => ({
                id: s.id,
                date: s.createdAt,
                customer: s.customer?.name ?? "Walk-in",
                total: s.totalAmount,
                due: s.totalAmount - s.paidAmount,
            })),
        });
    } catch (err) {
        console.error("Cashier dashboard error:", err);
        res.status(500).json({ error: "Failed to fetch dashboard stats" });
    }
};
