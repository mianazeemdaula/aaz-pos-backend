import { Request, Response } from "express";
import dayjs from "dayjs";
import { Prisma } from "../../generated/client/client";
import { prisma } from "../../prisma/prisma";
import { fmtDate, fmtCurrency, fmtQty, createReport, reportFilename, sendReport } from "./helpers";
import type { TableCell } from "../../utils/pdf/report-spec";
import { aggregateCategorySales, descendantIds, type Figures } from "../../services/reports/category-sales";

/**
 * Reports for analysing the business over any period: what sells and earns,
 * how trade moves day by day or month by month, what sits unsold, and what
 * comes back.
 */

const profitTone = (v: number) => (v < 0 ? ("danger" as const) : ("success" as const));
const pct = (part: number, whole: number) => (whole !== 0 ? (part / whole) * 100 : 0);
const pctText = (v: number) => `${v.toFixed(1)}%`;

/** Inclusive day range from the `from`/`to` query, defaulting to this month. */
function range(req: Request) {
    const from = (req.query.from as string) || dayjs().startOf("month").format("YYYY-MM-DD");
    const to = (req.query.to as string) || dayjs().format("YYYY-MM-DD");
    return {
        from,
        to,
        start: new Date(`${from}T00:00:00.000`),
        end: new Date(`${to}T23:59:59.999`),
        label: `${fmtDate(from)} \u2013 ${fmtDate(to)}`,
    };
}

/** Optional positive-integer id from the query; `null` means it was malformed. */
function idParam(req: Request, key: string): number | undefined | null {
    if (req.query[key] === undefined || req.query[key] === "") return undefined;
    const n = Number(req.query[key]);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/** Category (with its sub-categories) and brand filters shared by the product-level reports. */
async function productFilters(req: Request, res: Response) {
    const categoryId = idParam(req, "categoryId");
    const brandId = idParam(req, "brandId");
    if (categoryId === null || brandId === null) {
        res.status(400).json({ error: "categoryId and brandId must be positive integers" });
        return null;
    }
    const categories = await prisma.category.findMany({ select: { id: true, name: true, parentId: true } });
    let categoryIds: Set<number> | undefined;
    let categoryName = "All";
    if (categoryId !== undefined) {
        const cat = categories.find(c => c.id === categoryId);
        if (!cat) { res.status(404).json({ error: "Category not found" }); return null; }
        categoryIds = descendantIds(categoryId, categories);
        categoryName = cat.name;
    }
    let brandName = "All";
    if (brandId !== undefined) {
        const brand = await prisma.brand.findUnique({ where: { id: brandId }, select: { name: true } });
        if (!brand) { res.status(404).json({ error: "Brand not found" }); return null; }
        brandName = brand.name;
    }
    return { categories, categoryIds, categoryName, brandId, brandName };
}

/* ------------------------------------------------------------------ */
/* Product Sales & Profit                                              */
/* ------------------------------------------------------------------ */

export const getProductSalesReportPDF = async (req: Request, res: Response): Promise<void> => {
    try {
        const r = range(req);
        const pf = await productFilters(req, res);
        if (!pf) return;

        const productWhere: Prisma.ProductWhereInput = {};
        if (pf.categoryIds) productWhere.categoryId = { in: [...pf.categoryIds] };
        if (pf.brandId) productWhere.brandId = pf.brandId;
        const filtered = pf.categoryIds || pf.brandId;

        // Whole baskets are loaded so each invoice discount is shared over all its lines.
        const sales = await prisma.sale.findMany({
            where: {
                createdAt: { gte: r.start, lte: r.end },
                ...(filtered ? { items: { some: { variant: { product: productWhere } } } } : {}),
            },
            select: {
                id: true,
                discount: true,
                items: {
                    select: {
                        quantity: true, totalPrice: true, avgCostPrice: true,
                        variant: { select: { id: true, name: true, product: { select: { id: true, name: true, categoryId: true, brandId: true } } } },
                    },
                },
            },
        });

        const result = aggregateCategorySales(sales, pf.categories, pf.categoryIds);
        let items = result.items;
        if (pf.brandId) {
            const brandVariants = new Set(
                sales.flatMap(s => s.items).filter(l => l.variant.product.brandId === pf.brandId).map(l => l.variant.id),
            );
            items = items.filter(it => brandVariants.has(it.variantId));
        }
        items = [...items].sort((a, b) => b.netSales - a.netSales);

        // Unfiltered by brand, the aggregate's own totals are exact; summing rounded lines drifts by paisa.
        const t = !pf.brandId ? result.totals : items.reduce<Figures>((acc, it) => {
            for (const k of Object.keys(acc) as (keyof Figures)[]) acc[k] += it[k];
            return acc;
        }, { qtySold: 0, qtyReturned: 0, grossSales: 0, returns: 0, invoiceDiscount: 0, netSales: 0, cost: 0, profit: 0 });
        const margin = pct(t.profit, t.netSales);

        const report = createReport({
            title: "Product Sales & Profit",
            subtitle: "What sold, what it earned, and what it cost",
            filename: reportFilename("product-sales-profit"),
            orientation: "landscape",
            filters: { Period: r.label, Category: pf.categoryName, Brand: pf.brandName, Products: items.length },
        });

        const losing = items.filter(it => it.profit < 0).length;
        report.stats([
            { label: "Net Sales", value: fmtCurrency(t.netSales), tone: "primary" },
            { label: "Qty Sold", value: fmtQty(t.qtySold), note: t.qtyReturned ? `${fmtQty(t.qtyReturned)} returned` : undefined },
            { label: "Cost of Goods", value: fmtCurrency(t.cost), tone: "muted" },
            { label: "Gross Profit", value: fmtCurrency(t.profit), tone: profitTone(t.profit), note: `${pctText(margin)} margin` },
            { label: "Sold at a Loss", value: fmtQty(losing), tone: losing ? "danger" : "muted", note: losing ? "products below cost" : "none" },
        ]);

        if (!items.length) {
            report.note("No sales for the selected period and filters.");
            await sendReport(res, report);
            return;
        }

        report.section("Products", "Highest net sales first; share is of total net sales");
        report.table({
            columns: [
                { label: "#", width: 24, align: "center" },
                { label: "Product", width: "*" },
                { label: "Category", width: 110 },
                { label: "Qty Sold", width: 52, align: "right" },
                { label: "Returned", width: 50, align: "right" },
                { label: "Net Sales", width: 72, align: "right" },
                { label: "Cost", width: 68, align: "right" },
                { label: "Profit", width: 68, align: "right" },
                { label: "Margin", width: 44, align: "right" },
                { label: "Share", width: 42, align: "right" },
            ],
            rows: items.map((it, i): TableCell[] => [
                String(i + 1),
                it.name,
                it.categoryLabel,
                fmtQty(it.qtySold),
                fmtQty(it.qtyReturned),
                { text: fmtCurrency(it.netSales), align: "right", bold: true },
                fmtCurrency(it.cost),
                { text: fmtCurrency(it.profit), align: "right", tone: profitTone(it.profit) },
                pctText(it.margin),
                pctText(pct(it.netSales, t.netSales)),
            ]),
            totalRow: [
                { text: "Total", colSpan: 3 },
                fmtQty(t.qtySold),
                fmtQty(t.qtyReturned),
                fmtCurrency(t.netSales),
                fmtCurrency(t.cost),
                { text: fmtCurrency(t.profit), align: "right", tone: profitTone(t.profit) },
                pctText(margin),
                "100.0%",
            ],
        });

        await sendReport(res, report);
    } catch (err) {
        console.error("Product sales report error:", err);
        if (!res.headersSent) res.status(500).json({ error: "Failed to generate product sales report" });
    }
};

/* ------------------------------------------------------------------ */
/* Sales Summary by Day / Month                                        */
/* ------------------------------------------------------------------ */

type PeriodRow = { bucket: Date; bills: number; gross: number; returns: number; discount: number; cost: number; expenses: number };

export const getSalesSummaryReportPDF = async (req: Request, res: Response): Promise<void> => {
    try {
        const r = range(req);
        // Daily rows up to about two months, monthly beyond that, so the table stays readable.
        const grain: "day" | "month" = dayjs(r.to).diff(dayjs(r.from), "day") <= 62 ? "day" : "month";
        // Stored timestamps are UTC; bucket them on the server's wall clock like the dashboard does.
        const shift = Prisma.sql`make_interval(mins => ${-new Date().getTimezoneOffset()})`;

        const rows = await prisma.$queryRaw<PeriodRow[]>`
            select bucket,
                   sum(bills)::int          as "bills",
                   sum(gross)::float8       as "gross",
                   sum(returns)::float8     as "returns",
                   sum(discount)::float8    as "discount",
                   sum(cost)::float8        as "cost",
                   sum(expenses)::float8    as "expenses"
            from (
                select date_trunc(${grain}, s."createdAt" + ${shift}) as bucket,
                       count(*) filter (where s."totalAmount" >= 0)                       as bills,
                       coalesce(sum(s."totalAmount") filter (where s."totalAmount" >= 0), 0) as gross,
                       coalesce(sum(s."totalAmount") filter (where s."totalAmount" < 0), 0)  as returns,
                       coalesce(sum(s.discount), 0)                                       as discount,
                       0 as cost, 0 as expenses
                from sales s where s."createdAt" between ${r.start} and ${r.end} group by 1
                union all
                select date_trunc(${grain}, s."createdAt" + ${shift}), 0, 0, 0, 0,
                       coalesce(sum(si.quantity * si."avgCostPrice"), 0), 0
                from sale_items si join sales s on s.id = si."saleId"
                where s."createdAt" between ${r.start} and ${r.end} group by 1
                union all
                select date_trunc(${grain}, e.date + ${shift}), 0, 0, 0, 0, 0, coalesce(sum(e.amount), 0)
                from expenses e where e.date between ${r.start} and ${r.end} group by 1
            ) t
            group by bucket order by bucket`;

        const label = (b: Date) => {
            const iso = new Date(b).toISOString(); // already shifted to wall clock in SQL
            return grain === "month" ? dayjs(iso.slice(0, 7) + "-01").format("MMM YYYY") : dayjs(iso.slice(0, 10)).format("ddd, DD MMM YYYY");
        };
        const lines = rows.map(row => {
            const net = row.gross + row.returns;
            const profit = net - row.cost;
            return { ...row, net, profit, netProfit: profit - row.expenses, margin: pct(profit, net) };
        });
        const sum = (k: keyof (typeof lines)[number]) => lines.reduce((s, l) => s + (l[k] as number), 0);
        const T = {
            bills: sum("bills"), gross: sum("gross"), returns: sum("returns"), discount: sum("discount"),
            net: sum("net"), cost: sum("cost"), profit: sum("profit"), expenses: sum("expenses"), netProfit: sum("netProfit"),
        };
        const best = lines.reduce<(typeof lines)[number] | null>((b, l) => (!b || l.net > b.net ? l : b), null);

        const report = createReport({
            title: "Sales Summary",
            subtitle: grain === "day" ? "Day by day" : "Month by month",
            filename: reportFilename("sales-summary"),
            orientation: "landscape",
            filters: { Period: r.label, Grouped: grain === "day" ? "By day" : "By month" },
        });

        report.stats([
            { label: "Net Sales", value: fmtCurrency(T.net), tone: "primary", note: `${fmtQty(T.bills)} bills` },
            { label: grain === "day" ? "Average per Day" : "Average per Month", value: fmtCurrency(lines.length ? T.net / lines.length : 0), note: `${lines.length} with sales` },
            { label: "Average Bill", value: fmtCurrency(T.bills ? T.gross / T.bills : 0) },
            { label: "Gross Profit", value: fmtCurrency(T.profit), tone: profitTone(T.profit), note: `${pctText(pct(T.profit, T.net))} margin` },
            { label: "Net Profit", value: fmtCurrency(T.netProfit), tone: profitTone(T.netProfit), note: "after expenses" },
            { label: grain === "day" ? "Best Day" : "Best Month", value: best ? fmtCurrency(best.net) : "\u2014", note: best ? label(best.bucket) : undefined },
        ]);

        if (!lines.length) {
            report.note("No sales or expenses in the selected period.");
            await sendReport(res, report);
            return;
        }

        report.section(grain === "day" ? "Daily Figures" : "Monthly Figures", "Returns and expenses reduce profit; discounts are already out of sales");
        report.table({
            columns: [
                { label: grain === "day" ? "Day" : "Month", width: "*" },
                { label: "Bills", width: 44, align: "right" },
                { label: "Gross Sales", width: 76, align: "right" },
                { label: "Returns", width: 66, align: "right" },
                { label: "Discounts", width: 64, align: "right" },
                { label: "Net Sales", width: 78, align: "right" },
                { label: "Cost", width: 74, align: "right" },
                { label: "Gross Profit", width: 74, align: "right" },
                { label: "Margin", width: 44, align: "right" },
                { label: "Expenses", width: 66, align: "right" },
                { label: "Net Profit", width: 76, align: "right" },
            ],
            rows: lines.map((l): TableCell[] => [
                label(l.bucket),
                fmtQty(l.bills),
                fmtCurrency(l.gross),
                fmtCurrency(-l.returns),
                fmtCurrency(l.discount),
                { text: fmtCurrency(l.net), align: "right", bold: true },
                fmtCurrency(l.cost),
                { text: fmtCurrency(l.profit), align: "right", tone: profitTone(l.profit) },
                pctText(l.margin),
                fmtCurrency(l.expenses),
                { text: fmtCurrency(l.netProfit), align: "right", tone: profitTone(l.netProfit) },
            ]),
            totalRow: [
                "Total",
                fmtQty(T.bills),
                fmtCurrency(T.gross),
                fmtCurrency(-T.returns),
                fmtCurrency(T.discount),
                fmtCurrency(T.net),
                fmtCurrency(T.cost),
                { text: fmtCurrency(T.profit), align: "right", tone: profitTone(T.profit) },
                pctText(pct(T.profit, T.net)),
                fmtCurrency(T.expenses),
                { text: fmtCurrency(T.netProfit), align: "right", tone: profitTone(T.netProfit) },
            ],
        });

        await sendReport(res, report);
    } catch (err) {
        console.error("Sales summary report error:", err);
        if (!res.headersSent) res.status(500).json({ error: "Failed to generate sales summary report" });
    }
};

/* ------------------------------------------------------------------ */
/* Slow-Moving & Dead Stock                                            */
/* ------------------------------------------------------------------ */

type StockRow = {
    id: number; name: string; category: string | null; brand: string | null;
    stock: number; cost: number; sold: number; lastSold: Date | null;
};

export const getDeadStockReportPDF = async (req: Request, res: Response): Promise<void> => {
    try {
        const r = range(req);
        const pf = await productFilters(req, res);
        if (!pf) return;
        const catFilter = pf.categoryIds ? Prisma.sql`and p."categoryId" in (${Prisma.join([...pf.categoryIds])})` : Prisma.empty;
        const brandFilter = pf.brandId ? Prisma.sql`and p."brandId" = ${pf.brandId}` : Prisma.empty;

        // In-stock products, with units sold in the period and the last sale ever.
        const rows = await prisma.$queryRaw<StockRow[]>`
            select p.id, p.name, c.name as category, b.name as brand,
                   p."totalStock"::int as stock,
                   case when p."avgCostPrice" > 0 and p."avgCostPrice" < 1e9 then p."avgCostPrice" else 0 end::float8 as cost,
                   coalesce(sum(si.quantity * pv.factor) filter (where s."createdAt" between ${r.start} and ${r.end}), 0)::int as sold,
                   max(s."createdAt") as "lastSold"
            from products p
            left join categories c on c.id = p."categoryId"
            left join brands b on b.id = p."brandId"
            left join product_variants pv on pv."productId" = p.id
            left join sale_items si on si."variantId" = pv.id
            left join sales s on s.id = si."saleId" and s."totalAmount" >= 0
            where p.active = true and p."isService" = false and p."totalStock" > 0 ${catFilter} ${brandFilter}
            group by p.id, c.name, b.name`;

        const days = Math.max(1, dayjs(r.to).diff(dayjs(r.from), "day") + 1);
        const items = rows
            .map(x => ({
                ...x,
                value: x.stock * x.cost,
                // Days of stock left at this period's selling rate; Infinity when nothing sold.
                cover: x.sold > 0 ? (x.stock / x.sold) * days : Infinity,
            }))
            // Unsold first, then the slowest movers; at most 90 days of cover counts as moving.
            .filter(x => x.sold === 0 || x.cover > 90)
            .sort((a, b) => (a.sold === 0 ? 0 : 1) - (b.sold === 0 ? 0 : 1) || b.value - a.value);

        const dead = items.filter(x => x.sold === 0);
        const slow = items.filter(x => x.sold > 0);
        const deadValue = dead.reduce((s, x) => s + x.value, 0);
        const slowValue = slow.reduce((s, x) => s + x.value, 0);
        const allValue = rows.reduce((s, x) => s + x.stock * x.cost, 0);

        const report = createReport({
            title: "Slow-Moving & Dead Stock",
            subtitle: "Stock that is not selling, and the money tied up in it",
            filename: reportFilename("dead-stock"),
            orientation: "landscape",
            filters: { Period: r.label, Category: pf.categoryName, Brand: pf.brandName },
        });

        report.stats([
            { label: "Dead Stock", value: fmtCurrency(deadValue), tone: dead.length ? "danger" : "muted", note: `${fmtQty(dead.length)} products, no sales` },
            { label: "Slow-Moving", value: fmtCurrency(slowValue), tone: slow.length ? "warning" : "muted", note: `${fmtQty(slow.length)} products, 90+ days of stock` },
            { label: "Share of Stock Value", value: pctText(pct(deadValue + slowValue, allValue)), note: `of ${fmtCurrency(allValue)} at cost` },
        ]);

        if (!items.length) {
            report.note("Every in-stock product sold well in this period.");
            await sendReport(res, report);
            return;
        }

        report.section("Products", "Unsold products first, then the slowest movers; value is at average cost");
        report.table({
            columns: [
                { label: "#", width: 24, align: "center" },
                { label: "Product", width: "*" },
                { label: "Category", width: 100 },
                { label: "Brand", width: 80 },
                { label: "In Stock", width: 52, align: "right" },
                { label: "Avg Cost", width: 62, align: "right" },
                { label: "Stock Value", width: 74, align: "right" },
                { label: "Sold", width: 44, align: "right" },
                { label: "Days of Stock", width: 64, align: "right" },
                { label: "Last Sold", width: 70, align: "right" },
            ],
            rows: items.map((x, i): TableCell[] => [
                String(i + 1),
                x.name,
                x.category ?? "\u2014",
                x.brand ?? "\u2014",
                fmtQty(x.stock),
                fmtCurrency(x.cost),
                { text: fmtCurrency(x.value), align: "right", bold: true },
                fmtQty(x.sold),
                x.sold ? fmtQty(Math.round(x.cover)) : { text: "No sales", align: "right", tone: "danger" },
                x.lastSold ? fmtDate(x.lastSold) : { text: "Never", align: "right", tone: "danger" },
            ]),
            totalRow: [
                { text: "Total", colSpan: 4 },
                fmtQty(items.reduce((s, x) => s + x.stock, 0)),
                "",
                fmtCurrency(deadValue + slowValue),
                fmtQty(slow.reduce((s, x) => s + x.sold, 0)),
                "", "",
            ],
        });

        await sendReport(res, report);
    } catch (err) {
        console.error("Dead stock report error:", err);
        if (!res.headersSent) res.status(500).json({ error: "Failed to generate dead stock report" });
    }
};

/* ------------------------------------------------------------------ */
/* Sales Returns                                                       */
/* ------------------------------------------------------------------ */

export const getReturnsReportPDF = async (req: Request, res: Response): Promise<void> => {
    try {
        const r = range(req);
        const period = { createdAt: { gte: r.start, lte: r.end } };
        const [returns, salesAgg] = await Promise.all([
            prisma.sale.findMany({
                where: { ...period, totalAmount: { lt: 0 } },
                orderBy: { createdAt: "desc" },
                select: {
                    id: true, createdAt: true, totalAmount: true, parentSaleId: true, note: true,
                    customer: { select: { name: true } },
                    user: { select: { name: true } },
                    items: { select: { quantity: true, totalPrice: true, variant: { select: { id: true, name: true, product: { select: { name: true } } } } } },
                },
            }),
            prisma.sale.aggregate({ where: { ...period, totalAmount: { gte: 0 } }, _sum: { totalAmount: true }, _count: true }),
        ]);

        const returned = -returns.reduce((s, x) => s + x.totalAmount, 0);
        const gross = salesAgg._sum.totalAmount ?? 0;
        const byItem = new Map<number, { name: string; qty: number; amount: number; times: number }>();
        for (const ret of returns) {
            for (const l of ret.items) {
                const name = l.variant.name && l.variant.name.toLowerCase() !== "unit" && l.variant.name !== l.variant.product.name
                    ? `${l.variant.product.name} (${l.variant.name})` : l.variant.product.name;
                const e = byItem.get(l.variant.id) ?? { name, qty: 0, amount: 0, times: 0 };
                e.qty += Math.abs(l.quantity);
                e.amount += Math.abs(l.totalPrice);
                e.times += 1;
                byItem.set(l.variant.id, e);
            }
        }
        const items = [...byItem.values()].sort((a, b) => b.amount - a.amount);

        const report = createReport({
            title: "Sales Returns",
            subtitle: "What came back, how often, and how much",
            filename: reportFilename("sales-returns"),
            filters: { Period: r.label, Returns: returns.length },
        });

        report.stats([
            { label: "Returned Value", value: fmtCurrency(returned), tone: returned ? "warning" : "muted", note: `${fmtQty(returns.length)} returns` },
            { label: "Return Rate", value: pctText(pct(returned, gross)), note: `of ${fmtCurrency(gross)} sold` },
            { label: "Units Returned", value: fmtQty(items.reduce((s, x) => s + x.qty, 0)), note: `${fmtQty(items.length)} products` },
        ]);

        if (!returns.length) {
            report.note("No returns in the selected period.");
            await sendReport(res, report);
            return;
        }

        report.section("Most Returned Products", "Highest returned value first");
        report.table({
            columns: [
                { label: "#", width: 24, align: "center" },
                { label: "Product", width: "*" },
                { label: "Times", width: 44, align: "right" },
                { label: "Qty", width: 44, align: "right" },
                { label: "Amount", width: 80, align: "right" },
            ],
            rows: items.map((x, i): TableCell[] => [String(i + 1), x.name, fmtQty(x.times), fmtQty(x.qty), { text: fmtCurrency(x.amount), align: "right", bold: true }]),
        });

        report.section("Return Transactions", "Newest first");
        report.table({
            columns: [
                { label: "Date", width: 92 },
                { label: "Return #", width: 50, align: "right" },
                { label: "Sale #", width: 50, align: "right" },
                { label: "Customer", width: "*" },
                { label: "By", width: 80 },
                { label: "Items", width: 38, align: "right" },
                { label: "Amount", width: 72, align: "right" },
            ],
            rows: returns.map((x): TableCell[] => [
                fmtDate(x.createdAt, "DD MMM YYYY, hh:mm A"),
                String(x.id),
                x.parentSaleId ? String(x.parentSaleId) : "\u2014",
                x.customer?.name ?? "Walk-in",
                x.user?.name ?? "\u2014",
                fmtQty(x.items.reduce((s, l) => s + Math.abs(l.quantity), 0)),
                { text: fmtCurrency(-x.totalAmount), align: "right", bold: true },
            ]),
            totalRow: [{ text: "Total", colSpan: 6 }, fmtCurrency(returned)],
        });

        await sendReport(res, report);
    } catch (err) {
        console.error("Returns report error:", err);
        if (!res.headersSent) res.status(500).json({ error: "Failed to generate returns report" });
    }
};
