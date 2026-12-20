import { Request, Response } from "express";
import { prisma } from "../prisma/prisma";
import { getPaginationParams, createPaginatedResponse } from "../utils/pagination";
import { auditPostings, auditReference, auditSummary, parseCount } from "../services/stock/stock-audit";

const APPROVER_ROLES = ["ADMIN", "MANAGER"];

class AuditError extends Error {
    constructor(public status: number, message: string) { super(message); }
}

const fail = (res: Response, err: unknown, fallback: string) => {
    if (err instanceof AuditError) { res.status(err.status).json({ error: err.message }); return; }
    console.error(fallback, err);
    res.status(500).json({ error: fallback });
};

const userSelect = { select: { id: true, name: true } };
const STATUSES = ["DRAFT", "COMPLETED", "CANCELLED"];

/** The :id param as a positive integer; a junk id is a 400, not a Prisma 500. */
const auditIdOf = (req: Request) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AuditError(400, "Invalid audit id");
    return id;
};

export const listStockAudits = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip } = getPaginationParams(req);
    const status = req.query.status as string | undefined;
    if (status && !STATUSES.includes(status)) { res.status(400).json({ error: "Invalid status" }); return; }
    const where = status ? { status: status as any } : {};
    try {
        const [audits, total] = await Promise.all([
            prisma.stockAudit.findMany({
                where, skip, take: pageSize, orderBy: { createdAt: "desc" },
                include: {
                    createdBy: userSelect, completedBy: userSelect,
                    items: { select: { productId: true, systemQty: true, countedQty: true, unitCost: true } },
                },
            }),
            prisma.stockAudit.count({ where }),
        ]);
        const rows = audits.map(({ items, ...a }) => ({ ...a, reference: auditReference(a.id), summary: auditSummary(items) }));
        res.json(createPaginatedResponse(rows, total, page, pageSize));
    } catch (err) {
        fail(res, err, "Failed to fetch stock audits");
    }
};

export const getStockAudit = async (req: Request, res: Response): Promise<void> => {
    try {
        const audit = await prisma.stockAudit.findUnique({
            where: { id: auditIdOf(req) },
            include: {
                createdBy: userSelect, completedBy: userSelect,
                items: {
                    orderBy: { product: { name: "asc" } },
                    include: {
                        product: {
                            select: {
                                id: true, name: true, totalStock: true,
                                variants: { select: { barcode: true, factor: true } },
                            },
                        },
                    },
                },
            },
        });
        if (!audit) { res.status(404).json({ error: "Stock audit not found" }); return; }
        res.json({ ...audit, reference: auditReference(audit.id), summary: auditSummary(audit.items) });
    } catch (err) {
        fail(res, err, "Failed to fetch stock audit");
    }
};

/** Starts an audit by snapshotting current stock for every tracked product in scope. */
export const createStockAudit = async (req: Request, res: Response): Promise<void> => {
    const categoryId = req.body.categoryId ? Number(req.body.categoryId) : null;
    const brandId = req.body.brandId ? Number(req.body.brandId) : null;
    try {
        const products = await prisma.product.findMany({
            where: {
                active: true, isService: false,
                ...(categoryId ? { categoryId } : {}),
                ...(brandId ? { brandId } : {}),
            },
            select: { id: true, totalStock: true, avgCostPrice: true },
        });
        if (products.length === 0) { res.status(400).json({ error: "No products match this scope" }); return; }

        const audit = await prisma.stockAudit.create({
            data: {
                note: req.body.note || null, categoryId, brandId,
                createdById: req.user?.id ?? null,
                items: {
                    create: products.map((p) => ({ productId: p.id, systemQty: p.totalStock, unitCost: p.avgCostPrice })),
                },
            },
        });
        res.status(201).json({ ...audit, reference: auditReference(audit.id) });
    } catch (err) {
        fail(res, err, "Failed to create stock audit");
    }
};

/** Saves counts in bulk: body.items = [{ productId, countedQty, note? }]. */
export const saveStockAuditCounts = async (req: Request, res: Response): Promise<void> => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid audit id" }); return; }
    const items: unknown = req.body.items;
    if (!Array.isArray(items) || items.length === 0) {
        res.status(400).json({ error: "items are required" });
        return;
    }
    const updates: { productId: number; countedQty: number | null; note?: string }[] = [];
    for (const it of items) {
        const countedQty = parseCount(it?.countedQty);
        if (!Number.isInteger(it?.productId) || countedQty === undefined) {
            res.status(400).json({ error: "Each item needs a productId and a whole-number countedQty ≥ 0 (or null)" });
            return;
        }
        updates.push({ productId: it.productId, countedQty, note: typeof it.note === "string" ? it.note : undefined });
    }

    try {
        await prisma.$transaction(async (tx) => {
            const audit = await tx.stockAudit.findUnique({ where: { id }, select: { status: true } });
            if (!audit) throw new AuditError(404, "Stock audit not found");
            if (audit.status !== "DRAFT") throw new AuditError(409, "Only a draft audit can be edited");
            for (const u of updates) {
                const r = await tx.stockAuditItem.updateMany({
                    where: { auditId: id, productId: u.productId },
                    data: { countedQty: u.countedQty, ...(u.note !== undefined ? { note: u.note } : {}) },
                });
                if (r.count === 0) throw new AuditError(400, `Product ${u.productId} is not part of this audit`);
            }
        });
        res.json({ saved: updates.length });
    } catch (err) {
        fail(res, err, "Failed to save counts");
    }
};

/** Posts every counted variance as a STOCK_AUDIT movement and locks the audit. */
export const completeStockAudit = async (req: Request, res: Response): Promise<void> => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid audit id" }); return; }
    if (!APPROVER_ROLES.includes(req.user?.role ?? "")) {
        res.status(403).json({ error: "Only a manager or admin can complete a stock audit" });
        return;
    }
    try {
        const result = await prisma.$transaction(async (tx) => {
            // Flipping the status first makes a second, concurrent complete a no-op.
            const flipped = await tx.stockAudit.updateMany({
                where: { id, status: "DRAFT" },
                data: { status: "COMPLETED", completedAt: new Date(), completedById: req.user?.id ?? null },
            });
            if (flipped.count === 0) throw new AuditError(409, "Audit not found or not a draft");

            const items = await tx.stockAuditItem.findMany({ where: { auditId: id } });
            const postings = auditPostings(items);
            const reference = auditReference(id);
            for (const p of postings) {
                await tx.product.update({ where: { id: p.productId }, data: { totalStock: { increment: p.variance } } });
                await tx.stockMovement.create({
                    data: {
                        productId: p.productId, type: "STOCK_AUDIT", quantity: p.variance,
                        reference, referenceId: id, note: "Stock count variance", userId: req.user?.id ?? null,
                    },
                });
            }
            return auditSummary(items);
        }, { timeout: 60000 });
        res.json({ message: "Stock audit completed", summary: result });
    } catch (err) {
        fail(res, err, "Failed to complete stock audit");
    }
};

export const cancelStockAudit = async (req: Request, res: Response): Promise<void> => {
    try {
        const r = await prisma.stockAudit.updateMany({
            where: { id: auditIdOf(req), status: "DRAFT" },
            data: { status: "CANCELLED" },
        });
        if (r.count === 0) { res.status(409).json({ error: "Audit not found or not a draft" }); return; }
        res.json({ message: "Stock audit cancelled" });
    } catch (err) {
        fail(res, err, "Failed to cancel stock audit");
    }
};
