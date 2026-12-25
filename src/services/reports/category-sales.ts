/**
 * Category-wise sales aggregation (pure — no DB), used by the Category Sales report.
 *
 * Money rules, matching services/sales/sale-pricing.ts:
 *   line.totalPrice = (unitPrice − lineDiscount) × qty         (negative on returns)
 *   sale.totalAmount = Σ line.totalPrice − sale.discount + sale.taxAmount
 *
 * The invoice-level discount isn't on any line, so each line carries a share of
 * it in proportion to its value within its own sale. That share is computed over
 * ALL lines of the sale, even when a category filter hides some of them, so a
 * category's figures don't change depending on what else was in the basket.
 * Tax is excluded: it is collected for the government, not earned.
 */

export interface CategoryInfo {
    id: number;
    name: string;
    parentId: number | null;
}

export interface SaleLineInput {
    quantity: number;
    totalPrice: number;
    avgCostPrice: number;
    variant: {
        id: number;
        name: string;
        product: { id: number; name: string; categoryId: number };
    };
}

export interface SaleInput {
    id: number;
    discount: number;
    items: SaleLineInput[];
}

export interface Figures {
    qtySold: number;
    qtyReturned: number;
    grossSales: number;
    returns: number;
    invoiceDiscount: number;
    netSales: number;
    cost: number;
    profit: number;
}

export interface CategoryRow extends Figures {
    categoryId: number;
    label: string;
    margin: number; // % of net sales
    share: number;  // % of total net sales
    invoices: number;
}

export interface ItemRow extends Figures {
    variantId: number;
    name: string;
    categoryId: number;
    categoryLabel: string;
    margin: number;
}

export interface CategorySalesResult {
    categories: CategoryRow[];
    items: ItemRow[];
    totals: Figures & { margin: number; invoices: number };
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const emptyFigures = (): Figures => ({
    qtySold: 0, qtyReturned: 0, grossSales: 0, returns: 0,
    invoiceDiscount: 0, netSales: 0, cost: 0, profit: 0,
});

/** "Parent › Child" path; tolerates missing parents and cycles. */
export function categoryLabel(id: number, cats: Map<number, CategoryInfo>): string {
    const parts: string[] = [];
    const seen = new Set<number>();
    let cur = cats.get(id);
    while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        parts.unshift(cur.name);
        cur = cur.parentId != null ? cats.get(cur.parentId) : undefined;
    }
    return parts.length ? parts.join(" › ") : `Category #${id}`;
}

/** The category plus every descendant, for "include sub-categories" filtering. */
export function descendantIds(rootId: number, cats: Iterable<CategoryInfo>): Set<number> {
    const children = new Map<number, number[]>();
    for (const c of cats) {
        if (c.parentId == null) continue;
        const list = children.get(c.parentId) ?? [];
        list.push(c.id);
        children.set(c.parentId, list);
    }
    const out = new Set<number>([rootId]);
    const stack = [rootId];
    while (stack.length) {
        for (const child of children.get(stack.pop()!) ?? []) {
            if (!out.has(child)) { out.add(child); stack.push(child); }
        }
    }
    return out;
}

function addLine(f: Figures, qty: number, value: number, discountShare: number, cost: number) {
    if (qty >= 0) f.qtySold += qty; else f.qtyReturned += -qty;
    if (value >= 0) f.grossSales += value; else f.returns += -value;
    f.invoiceDiscount += discountShare;
    f.netSales += value - discountShare;
    f.cost += cost;
}

function finish(f: Figures): Figures {
    const out = { ...f };
    for (const k of Object.keys(out) as (keyof Figures)[]) out[k] = r2(out[k]);
    out.profit = r2(out.netSales - out.cost);
    return out;
}

const pct = (part: number, whole: number) => (whole !== 0 ? r2((part / whole) * 100) : 0);

export function aggregateCategorySales(
    sales: ReadonlyArray<SaleInput>,
    categories: ReadonlyArray<CategoryInfo>,
    filter?: ReadonlySet<number>,
): CategorySalesResult {
    const catMap = new Map(categories.map(c => [c.id, c]));
    const byCat = new Map<number, Figures & { invoiceIds: Set<number> }>();
    const byItem = new Map<number, Figures & { name: string; categoryId: number }>();
    const total = emptyFigures();
    const totalInvoices = new Set<number>();

    for (const sale of sales) {
        const subtotal = sale.items.reduce((s, l) => s + l.totalPrice, 0);
        const invoiceDiscount = Number(sale.discount) || 0;

        for (const line of sale.items) {
            const catId = line.variant.product.categoryId;
            if (filter && !filter.has(catId)) continue;

            const share = subtotal !== 0 ? invoiceDiscount * (line.totalPrice / subtotal) : 0;
            const cost = (Number(line.avgCostPrice) || 0) * line.quantity;

            const c = byCat.get(catId) ?? { ...emptyFigures(), invoiceIds: new Set<number>() };
            addLine(c, line.quantity, line.totalPrice, share, cost);
            c.invoiceIds.add(sale.id);
            byCat.set(catId, c);

            const product = line.variant.product;
            const itemName = line.variant.name && line.variant.name.toLowerCase() !== "unit" && line.variant.name !== product.name
                ? `${product.name} (${line.variant.name})`
                : product.name;
            const it = byItem.get(line.variant.id) ?? { ...emptyFigures(), name: itemName, categoryId: catId };
            addLine(it, line.quantity, line.totalPrice, share, cost);
            byItem.set(line.variant.id, it);

            addLine(total, line.quantity, line.totalPrice, share, cost);
            totalInvoices.add(sale.id);
        }
    }

    const totals = finish(total);

    const categoryRows: CategoryRow[] = [...byCat.entries()]
        .map(([categoryId, f]) => {
            const fin = finish(f);
            return {
                ...fin,
                categoryId,
                label: categoryLabel(categoryId, catMap),
                margin: pct(fin.profit, fin.netSales),
                share: pct(fin.netSales, totals.netSales),
                invoices: f.invoiceIds.size,
            };
        })
        .sort((a, b) => b.netSales - a.netSales || a.label.localeCompare(b.label));

    const order = new Map(categoryRows.map((c, i) => [c.categoryId, i]));
    const itemRows: ItemRow[] = [...byItem.entries()]
        .map(([variantId, f]) => {
            const fin = finish(f);
            return {
                ...fin,
                variantId,
                name: f.name,
                categoryId: f.categoryId,
                categoryLabel: categoryLabel(f.categoryId, catMap),
                margin: pct(fin.profit, fin.netSales),
            };
        })
        .sort((a, b) =>
            (order.get(a.categoryId)! - order.get(b.categoryId)!) || b.netSales - a.netSales || a.name.localeCompare(b.name));

    return {
        categories: categoryRows,
        items: itemRows,
        totals: { ...totals, margin: pct(totals.profit, totals.netSales), invoices: totalInvoices.size },
    };
}
