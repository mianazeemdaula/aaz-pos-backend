import { Request, Response } from "express";
import { prisma } from "../../prisma/prisma";
import { fmtDate, fmtCurrency, createReport, reportFilename, sendReport } from "./helpers";
import type { TableCell } from "../../utils/pdf/report-spec";
import { loyaltySummary } from "../../services/loyalty/loyalty-repository";
import { rewardStatus } from "../../services/loyalty/loyalty";

const TOP_CUSTOMERS = 50;

/** Rewards issued and used, discount given, and the period's repeat customers. ?from&to, default last 30 days. */
export const getLoyaltyReportPDF = async (req: Request, res: Response): Promise<void> => {
    const to = req.query.to ? new Date(`${req.query.to}T23:59:59.999`) : new Date();
    const from = req.query.from ? new Date(`${req.query.from}T00:00:00.000`) : new Date(to.getTime() - 30 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
        res.status(400).json({ error: "Invalid date" });
        return;
    }
    const period = { gte: from, lte: to };

    try {
        const [summary, rewards, groups] = await Promise.all([
            loyaltySummary(from, to),
            prisma.coupon.findMany({
                where: { code: { startsWith: "LOY-" }, createdAt: period },
                orderBy: { createdAt: "desc" },
                select: {
                    code: true, description: true, createdAt: true, endDate: true, giftVariantId: true,
                    customer: { select: { name: true } },
                    sales: { select: { couponDiscount: true } },
                },
            }),
            prisma.sale.groupBy({
                by: ["customerId"],
                where: { createdAt: period, totalAmount: { gt: 0 }, customerId: { not: null } },
                _count: { _all: true },
                _sum: { totalAmount: true },
                _max: { createdAt: true },
            }),
        ]);

        const repeat = groups
            .filter((g) => g._count._all >= 2)
            .sort((a, b) => (b._sum.totalAmount ?? 0) - (a._sum.totalAmount ?? 0))
            .slice(0, TOP_CUSTOMERS);
        const names = await prisma.customer.findMany({
            where: { id: { in: repeat.map((g) => g.customerId!) } },
            select: { id: true, name: true, phone: true },
        });

        const report = createReport({
            title: "Loyalty Report",
            subtitle: "Repeat customers and the rewards they earned",
            filename: reportFilename("loyalty-report"),
            filters: { From: fmtDate(from), To: fmtDate(to) },
        });

        report.stats([
            { label: "Rewards Issued", value: String(summary.rewardsIssued), tone: "primary" },
            { label: "Rewards Used", value: String(summary.rewardsUsed), tone: "success" },
            { label: "Discount Given", value: fmtCurrency(summary.discountGiven), tone: "warning" },
            {
                label: "Repeat Customer Sales",
                value: `${Math.round(summary.repeatShare * 100)}%`,
                tone: "primary",
                note: `${fmtCurrency(summary.repeatSales)} of ${fmtCurrency(summary.totalSales)}`,
            },
        ]);

        report.section("Top Repeat Customers", `${repeat.length} customer(s) with 2+ bills in the period`);
        if (repeat.length === 0) {
            report.note("No customer bought more than once in this period.");
        } else {
            const rows: TableCell[][] = repeat.map((g, i) => {
                const c = names.find((n) => n.id === g.customerId);
                return [
                    String(i + 1),
                    c?.name ?? `#${g.customerId}`,
                    c?.phone ?? "N/A",
                    { text: String(g._count._all), align: "center" as const },
                    { text: fmtCurrency(g._sum.totalAmount ?? 0), align: "right" as const },
                    fmtDate(g._max.createdAt),
                ];
            });
            report.table({
                columns: [
                    { label: "#", width: 28, align: "center" },
                    { label: "Customer", width: "*" },
                    { label: "Phone", width: 90, align: "center" },
                    { label: "Bills", width: 50, align: "center" },
                    { label: "Spend", width: 90, align: "right" },
                    { label: "Last Visit", width: 80, align: "center" },
                ],
                rows,
            });
        }

        report.section("Rewards Issued", `${rewards.length} reward(s)`);
        if (rewards.length === 0) {
            report.note("No rewards were issued in this period.");
        } else {
            const now = new Date();
            const rows: TableCell[][] = rewards.map((r) => {
                const used = r.sales.length > 0;
                const status = rewardStatus(r.sales.length, r.endDate, now);
                return [
                    r.code,
                    r.customer?.name ?? "N/A",
                    (r.description ?? "").replace(/^Loyalty reward:\s*/, ""),
                    fmtDate(r.createdAt),
                    fmtDate(r.endDate),
                    { text: !used ? "-" : r.giftVariantId ? "Gift" : fmtCurrency(r.sales.reduce((s, x) => s + x.couponDiscount, 0)), align: "right" as const },
                    {
                        text: status, align: "center" as const,
                        tone: status === "USED" ? ("success" as const) : status === "EXPIRED" ? ("danger" as const) : ("primary" as const),
                    },
                ];
            });
            report.table({
                columns: [
                    { label: "Code", width: 70 },
                    { label: "Customer", width: "*" },
                    { label: "Reward", width: 100 },
                    { label: "Earned", width: 70, align: "center" },
                    { label: "Valid Till", width: 70, align: "center" },
                    { label: "Discount", width: 70, align: "right" },
                    { label: "Status", width: 60, align: "center" },
                ],
                rows,
            });
        }

        await sendReport(res, report);
    } catch (error) {
        console.error("Loyalty report PDF error:", error);
        res.status(500).json({ error: "Failed to generate loyalty report PDF", message: error instanceof Error ? error.message : "Unknown error" });
    }
};
