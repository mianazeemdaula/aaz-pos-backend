import { Router, type Request, type Response, type NextFunction } from "express";
import { createHash, randomUUID, timingSafeEqual } from "crypto";
import { prisma } from "../prisma/prisma";
import { parLevel, parseRange, purchaseVariant, toMinor, trustedCost, validateDraftInput } from "./agent-math";

/**
 * Read-mostly API for the Retail AI Agent (packages/connectors/our-pos).
 *
 *  - Authenticated with a single shared secret (AGENT_API_TOKEN), not a user JWT.
 *    When the variable is unset every route answers 503, so the integration is
 *    off by default.
 *  - All money leaves as integer paisa. Figures follow the dashboard's rules
 *    (returns net off, COGS = quantity × avgCostPrice snapshot).
 *  - The agent can never create a Purchase. An approved order becomes a Held
 *    Purchase that staff open (F9 on the purchase screen) when the goods arrive.
 */

const router = Router();

const SOLD_WINDOW_DAYS = Number(process.env.AGENT_SOLD_WINDOW_DAYS ?? 60);
const COVER_DAYS = Number(process.env.AGENT_COVER_DAYS ?? 14);

const CAPABILITIES = [
    "sales.summary",
    "profit.summary",
    "inventory.read",
    "inventory.low_stock",
    "suppliers.read",
    "purchase_orders.draft",
    "purchase_orders.submit",
];

const sha = (s: string) => createHash("sha256").update(s).digest();

function agentAuth(req: Request, res: Response, next: NextFunction) {
    const expected = process.env.AGENT_API_TOKEN;
    if (!expected) {
        res.status(503).json({ error: "Agent integration is disabled (AGENT_API_TOKEN not set)" });
        return;
    }
    const header = req.headers.authorization ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!given || !timingSafeEqual(sha(given), sha(expected))) {
        res.status(401).json({ error: "Unauthorized" });
        return;
    }
    next();
}

router.use(agentAuth);

function rangeOr400(req: Request, res: Response) {
    const r = parseRange(req.query.from, req.query.to);
    if (!r) res.status(400).json({ error: "from and to must be YYYY-MM-DD with from <= to" });
    return r;
}

const limitParam = (v: unknown, def: number, max: number) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? Math.min(n, max) : def;
};

router.get("/capabilities", (_req, res) => {
    res.json({ capabilities: CAPABILITIES });
});

// ─── Sales & profit ─────────────────────────────────────────────────────────

async function salesFigures(start: Date, end: Date) {
    const where = { createdAt: { gte: start, lt: end } };
    const [all, orders, items] = await Promise.all([
        prisma.sale.aggregate({ where, _sum: { totalAmount: true, discount: true } }),
        prisma.sale.count({ where: { ...where, totalAmount: { gte: 0 } } }),
        prisma.$queryRaw<{ cogs: number; itemDiscounts: number }[]>`
            select coalesce(sum(si.quantity * si."avgCostPrice"), 0)::float8 as "cogs",
                   coalesce(sum(si.discount * si.quantity), 0)::float8       as "itemDiscounts"
            from sale_items si join sales s on s.id = si."saleId"
            where s."createdAt" >= ${start} and s."createdAt" < ${end}`,
    ]);
    return {
        net: all._sum.totalAmount ?? 0,
        billDiscount: all._sum.discount ?? 0,
        orders,
        cogs: items[0]?.cogs ?? 0,
        itemDiscounts: items[0]?.itemDiscounts ?? 0,
    };
}

router.get("/sales-summary", async (req, res) => {
    const r = rangeOr400(req, res);
    if (!r) return;
    const [f, top] = await Promise.all([
        salesFigures(r.start, r.end),
        prisma.$queryRaw<{ productId: number; name: string; quantity: number; revenue: number }[]>`
            select p.id as "productId", p.name,
                   sum(si.quantity * pv.factor)::float8 as "quantity",
                   sum(si."totalPrice")::float8         as "revenue"
            from sale_items si
            join sales s            on s.id = si."saleId"
            join product_variants pv on pv.id = si."variantId"
            join products p          on p.id = pv."productId"
            where s."createdAt" >= ${r.start} and s."createdAt" < ${r.end}
            group by p.id, p.name
            order by "revenue" desc
            limit 5`,
    ]);
    const netMinor = toMinor(f.net);
    const discountsMinor = toMinor(f.billDiscount + f.itemDiscounts);
    res.json({
        range: { from: req.query.from, to: req.query.to },
        orderCount: f.orders,
        grossSalesMinor: netMinor + discountsMinor,
        discountsMinor,
        netSalesMinor: netMinor,
        averageOrderValueMinor: f.orders ? Math.round(netMinor / f.orders) : 0,
        topProducts: top.map((t) => ({
            productId: String(t.productId),
            name: t.name,
            quantity: t.quantity,
            revenueMinor: toMinor(t.revenue),
        })),
    });
});

router.get("/profit-summary", async (req, res) => {
    const r = rangeOr400(req, res);
    if (!r) return;
    const f = await salesFigures(r.start, r.end);
    const net = toMinor(f.net);
    const cogs = toMinor(f.cogs);
    res.json({
        range: { from: req.query.from, to: req.query.to },
        netSalesMinor: net,
        costOfGoodsMinor: cogs,
        grossProfitMinor: net - cogs,
        grossMarginBps: net ? Math.round(((net - cogs) * 10_000) / net) : 0,
    });
});

// ─── Inventory ──────────────────────────────────────────────────────────────

type StockRow = {
    id: number;
    name: string;
    totalStock: number;
    reorderLevel: number;
    avgCostPrice: number;
    soldQty: number;
    supplierId: number | null;
    lastUnitCost: number | null;
};

/**
 * Low stock = at or below reorder level AND sold within the window, so the
 * thousands of dormant items left on the default reorder level don't flood the
 * list. Most urgent first.
 */
async function lowStockRows(limit: number, productIds?: number[]) {
    const since = new Date(Date.now() - SOLD_WINDOW_DAYS * 86_400_000);
    const ids = productIds?.length ? productIds : null;
    return prisma.$queryRaw<StockRow[]>`
        with sold as (
            select pv."productId", sum(si.quantity * pv.factor)::float8 as qty
            from sale_items si
            join sales s on s.id = si."saleId"
            join product_variants pv on pv.id = si."variantId"
            where s."createdAt" >= ${since} and s."totalAmount" >= 0
            group by pv."productId"
        ),
        last_buy as (
            select distinct on (pi."productId") pi."productId", pu."supplierId", pi."unitCost"
            from purchase_items pi
            join purchases pu on pu.id = pi."purchaseId"
            where pu.parent_purchase_id is null and pi.quantity > 0
            order by pi."productId", pu.date desc, pu.id desc
        )
        select p.id, p.name, p."totalStock", p."reorderLevel", p."avgCostPrice",
               sold.qty as "soldQty", lb."supplierId", lb."unitCost" as "lastUnitCost"
        from products p
        join sold on sold."productId" = p.id
        left join last_buy lb on lb."productId" = p.id
        where p.active = true and p."isService" = false
          and p."totalStock" <= p."reorderLevel"
          and (${ids}::int[] is null or p.id = any(${ids}::int[]))
        order by (p."totalStock"::float8 / greatest(p."reorderLevel", 1)) asc, sold.qty desc
        limit ${limit}`;
}

/**
 * Named products whatever their stock level (the user asked to order them),
 * with the same supplier / cost / par-level rules as lowStockRows.
 */
async function productRowsByIds(ids: number[]) {
    const since = new Date(Date.now() - SOLD_WINDOW_DAYS * 86_400_000);
    return prisma.$queryRaw<StockRow[]>`
        with sold as (
            select pv."productId", sum(si.quantity * pv.factor)::float8 as qty
            from sale_items si
            join sales s on s.id = si."saleId"
            join product_variants pv on pv.id = si."variantId"
            where s."createdAt" >= ${since} and s."totalAmount" >= 0
              and pv."productId" = any(${ids}::int[])
            group by pv."productId"
        ),
        last_buy as (
            select distinct on (pi."productId") pi."productId", pu."supplierId", pi."unitCost"
            from purchase_items pi
            join purchases pu on pu.id = pi."purchaseId"
            where pu.parent_purchase_id is null and pi.quantity > 0 and pi."productId" = any(${ids}::int[])
            order by pi."productId", pu.date desc, pu.id desc
        )
        select p.id, p.name, p."totalStock", p."reorderLevel", p."avgCostPrice",
               coalesce(sold.qty, 0)::float8 as "soldQty", lb."supplierId", lb."unitCost" as "lastUnitCost"
        from products p
        left join sold on sold."productId" = p.id
        left join last_buy lb on lb."productId" = p.id
        where p.active = true and p."isService" = false and p.id = any(${ids}::int[])`;
}

async function toAgentProducts(rows: StockRow[]) {
    const variants = await prisma.productVariant.findMany({
        where: { productId: { in: rows.map((r) => r.id) } },
        select: { id: true, productId: true, barcode: true, price: true, factor: true, isDefault: true },
    });
    return rows.map((r) => {
        const v = purchaseVariant(variants.filter((x) => x.productId === r.id));
        const factor = v?.factor || 1;
        const basePrice = v ? v.price / factor : 0;
        const cost = r.lastUnitCost && r.lastUnitCost > 0 ? r.lastUnitCost : trustedCost(r.avgCostPrice, basePrice);
        return {
            id: String(r.id),
            sku: v?.barcode ?? String(r.id),
            name: r.name,
            stock: r.totalStock,
            reorderLevel: r.reorderLevel,
            parLevel: parLevel(r.reorderLevel, r.soldQty, SOLD_WINDOW_DAYS, COVER_DAYS),
            packSize: factor,
            unitCostMinor: toMinor(cost),
            priceMinor: toMinor(basePrice),
            ...(r.supplierId ? { supplierId: String(r.supplierId) } : {}),
        };
    });
}

router.get("/low-stock", async (req, res) => {
    const ids =
        typeof req.query.productIds === "string" && req.query.productIds
            ? req.query.productIds.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0)
            : undefined;
    const rows = await lowStockRows(limitParam(req.query.limit, 50, 200), ids);
    res.json(await toAgentProducts(rows));
});

router.get("/products", async (req, res) => {
    const ids =
        typeof req.query.ids === "string"
            ? [...new Set(req.query.ids.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200)
            : [];
    if (!ids.length) {
        res.status(400).json({ error: "ids is required (comma-separated product ids)" });
        return;
    }
    res.json(await toAgentProducts(await productRowsByIds(ids)));
});

router.get("/inventory", async (req, res) => {
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const products = await prisma.product.findMany({
        where: { active: true, isService: false, ...(search ? { name: { contains: search, mode: "insensitive" } } : {}) },
        select: {
            id: true, name: true, totalStock: true, reorderLevel: true, avgCostPrice: true,
            variants: { select: { id: true, barcode: true, price: true, factor: true, isDefault: true } },
        },
        orderBy: { name: "asc" },
        take: limitParam(req.query.limit, 100, 500),
    });
    res.json(
        products.map((p) => {
            const v = purchaseVariant(p.variants);
            const factor = v?.factor || 1;
            const basePrice = v ? v.price / factor : 0;
            return {
                id: String(p.id),
                sku: v?.barcode ?? String(p.id),
                name: p.name,
                stock: p.totalStock,
                reorderLevel: p.reorderLevel,
                parLevel: p.reorderLevel * 2,
                packSize: factor,
                unitCostMinor: toMinor(trustedCost(p.avgCostPrice, basePrice)),
                priceMinor: toMinor(basePrice),
            };
        }),
    );
});

router.get("/suppliers", async (_req, res) => {
    const suppliers = await prisma.supplier.findMany({
        where: { active: true },
        select: { id: true, name: true, phone: true },
        orderBy: { name: "asc" },
    });
    res.json(suppliers.map((s) => ({ id: String(s.id), name: s.name, ...(s.phone ? { phone: s.phone } : {}) })));
});

// ─── Purchase orders ────────────────────────────────────────────────────────

/** Prices every line from the database; amounts sent by the caller are ignored. */
async function priceDraft(input: { supplierId: number; lines: { productId: number; quantity: number }[] }) {
    const supplier = await prisma.supplier.findFirst({ where: { id: input.supplierId, active: true } });
    if (!supplier) return { error: `Supplier ${input.supplierId} not found` } as const;
    const ids = input.lines.map((l) => l.productId);
    const [products, lastCosts] = await Promise.all([
        prisma.product.findMany({
            where: { id: { in: ids }, active: true },
            include: { variants: true, category: true, brand: true },
        }),
        prisma.$queryRaw<{ productId: number; unitCost: number }[]>`
            select distinct on (pi."productId") pi."productId", pi."unitCost"
            from purchase_items pi join purchases pu on pu.id = pi."purchaseId"
            where pu.parent_purchase_id is null and pi.quantity > 0 and pi."productId" = any(${ids}::int[])
            order by pi."productId", pu.date desc, pu.id desc`,
    ]);
    const costOf = new Map(lastCosts.map((c) => [c.productId, c.unitCost]));
    const lines = [];
    for (const l of input.lines) {
        const p = products.find((x) => x.id === l.productId);
        if (!p) return { error: `Product ${l.productId} not found or inactive` } as const;
        const v = purchaseVariant(p.variants);
        if (!v) return { error: `Product ${p.name} has no variant` } as const;
        const factor = v.factor || 1;
        if (l.quantity % factor !== 0) return { error: `${p.name} must be ordered in multiples of ${factor}` } as const;
        const last = costOf.get(p.id);
        const unitCost = last && last > 0 ? last : trustedCost(p.avgCostPrice, v.price / factor);
        lines.push({ product: p, variant: v, quantity: l.quantity, unitCost });
    }
    return { supplier, lines } as const;
}

router.post("/purchase-orders/drafts", async (req, res) => {
    const input = validateDraftInput(req.body);
    if (typeof input === "string") {
        res.status(400).json({ error: input });
        return;
    }
    const priced = await priceDraft(input);
    if ("error" in priced) {
        res.status(422).json({ error: priced.error });
        return;
    }
    const lines = priced.lines.map((l) => {
        const unitCostMinor = toMinor(l.unitCost);
        return {
            productId: String(l.product.id),
            name: l.product.name,
            quantity: l.quantity,
            unitCostMinor,
            lineTotalMinor: unitCostMinor * l.quantity,
        };
    });
    // Drafts are not stored: the agent keeps the draft inside its approval
    // request and sends it back on submit, where it is re-priced from the DB.
    res.json({
        id: `agd_${randomUUID()}`,
        supplierId: String(priced.supplier.id),
        supplierName: priced.supplier.name,
        lines,
        totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0),
        status: "draft",
        createdAt: new Date().toISOString(),
    });
});

async function agentPosUserId(): Promise<number | null> {
    const configured = Number(process.env.AGENT_POS_USER_ID);
    if (Number.isInteger(configured) && configured > 0) return configured;
    const admin = await prisma.user.findFirst({ where: { role: "ADMIN", status: true }, orderBy: { id: "asc" } });
    return admin?.id ?? null;
}

/**
 * Turn an owner-approved draft into a Held Purchase. Idempotent: the same
 * Idempotency-Key returns the held purchase created the first time.
 */
router.post("/purchase-orders/submit", async (req, res) => {
    const key = String(req.headers["idempotency-key"] ?? "");
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(key)) {
        res.status(400).json({ error: "Idempotency-Key header is required" });
        return;
    }
    const draft = req.body?.draft;
    const input = validateDraftInput({ supplierId: draft?.supplierId, lines: draft?.lines });
    if (typeof input === "string" || typeof draft?.id !== "string") {
        res.status(400).json({ error: typeof input === "string" ? input : "draft.id is required" });
        return;
    }
    const userId = await agentPosUserId();
    if (!userId) {
        res.status(500).json({ error: "No active ADMIN user to own the held purchase (set AGENT_POS_USER_ID)" });
        return;
    }

    const result = await prisma.$transaction(async (tx) => {
        // Serialise submits for the same key so a retry can never create a second order.
        await tx.$executeRaw`select pg_advisory_xact_lock(hashtext(${key}))`;
        const existing = await tx.heldPurchase.findFirst({
            where: { purchaseData: { path: ["agent", "idempotencyKey"], equals: key } },
        });
        if (existing) return { held: existing };

        const priced = await priceDraft(input);
        if ("error" in priced) return { error: priced.error };
        const s = priced.supplier;
        const purchaseData = {
            refNo: "",
            supplierId: s.id,
            supplierSnapshot: { id: s.id, name: s.name, phone: s.phone, address: s.address, city: s.city, active: s.active },
            discount: 0,
            taxAmount: 0,
            expenses: 0,
            accountAmounts: {},
            items: priced.lines.map(({ product: p, variant: v, quantity, unitCost }) => {
                const factor = v.factor || 1;
                const qty = quantity / factor;
                const variantCost = Math.round(unitCost * factor * 100) / 100;
                const snap = (x: typeof v) => ({
                    id: x.id, productId: x.productId, name: x.name, barcode: x.barcode, price: x.price,
                    retail: x.retail, wholesale: x.wholesale, factor: x.factor, isDefault: x.isDefault,
                });
                return {
                    productId: p.id,
                    variantId: v.id,
                    qty,
                    unitCost: variantCost,
                    totalCost: Math.round(variantCost * qty * 100) / 100,
                    discount: 0,
                    discountType: "FIXED",
                    sellingPrice: v.price,
                    variantSnapshot: snap(v),
                    productSnapshot: {
                        id: p.id, name: p.name, avgCostPrice: p.avgCostPrice, categoryId: p.categoryId,
                        reorderLevel: p.reorderLevel, allowNegative: p.allowNegative, active: p.active,
                        totalStock: p.totalStock, category: p.category, brand: p.brand,
                        variants: p.variants.map(snap),
                    },
                };
            }),
            agent: { idempotencyKey: key, draftId: draft.id, approvedAt: new Date().toISOString() },
        };
        const held = await tx.heldPurchase.create({
            data: {
                userId,
                status: "HELD",
                note: `AI purchase order for ${s.name} — approved by owner`,
                purchaseData,
            },
        });
        return { held };
    });

    if ("error" in result) {
        res.status(422).json({ error: result.error });
        return;
    }
    res.json({
        draftId: draft.id,
        purchaseOrderId: `HELD-${result.held.id}`,
        status: "submitted",
        submittedAt: result.held.createdAt.toISOString(),
    });
});

// The agent expects JSON; never leak stack traces or HTML error pages.
router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("[agent]", err);
    res.status(500).json({ error: "Internal error" });
});

export default router;
