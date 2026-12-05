import { Request, Response } from "express";
import { prisma } from "../prisma/prisma";
import { getPaginationParams, createPaginatedResponse } from "../utils/pagination";
import { couponRejection, normaliseCouponCode } from "../services/sales/coupons";

const DISCOUNT_TYPES = ["PERCENTAGE", "FIXED_AMOUNT"];

const optNumber = (v: unknown): number | null => {
    if (v === undefined || v === null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
};

/** Validate and normalise a create/update body. Returns { data } or { error }. */
function parseCouponBody(body: any, partial: boolean): { data?: Record<string, unknown>; error?: string } {
    const data: Record<string, unknown> = {};

    if (body.code !== undefined || !partial) {
        const code = normaliseCouponCode(body.code);
        if (!code) return { error: "code is required" };
        if (!/^[A-Z0-9_-]{3,32}$/.test(code)) return { error: "code must be 3-32 letters, digits, - or _" };
        data.code = code;
    }
    if (body.description !== undefined) data.description = body.description ? String(body.description) : null;

    if (body.discountType !== undefined || !partial) {
        if (!DISCOUNT_TYPES.includes(body.discountType)) return { error: `discountType must be one of: ${DISCOUNT_TYPES.join(", ")}` };
        data.discountType = body.discountType;
    }
    if (body.discountValue !== undefined || !partial) {
        const v = Number(body.discountValue);
        // 0 = lucky draw only: no discount, the description is the prize.
        if (!Number.isFinite(v) || v < 0) return { error: "discountValue must be 0 or more" };
        if (v === 0 && !String(body.description ?? "").trim() && !body.giftVariantId) {
            return { error: "Pick a gift item or describe the lucky-draw prize" };
        }
        const type = body.discountType ?? undefined;
        if (type === "PERCENTAGE" && v > 100) return { error: "A percentage discount cannot exceed 100" };
        data.discountValue = v;
    }

    for (const key of ["maxDiscount", "minPurchaseAmount"] as const) {
        if (body[key] === undefined) continue;
        const v = optNumber(body[key]);
        if (v !== null && (Number.isNaN(v) || v < 0)) return { error: `${key} must be 0 or more` };
        data[key] = v;
    }
    for (const key of ["usageLimit", "perCustomerLimit", "customerId", "giftVariantId"] as const) {
        if (body[key] === undefined) continue;
        const v = optNumber(body[key]);
        if (v !== null && (Number.isNaN(v) || !Number.isInteger(v) || v < 1)) return { error: `${key} must be a whole number of 1 or more` };
        data[key] = v;
    }

    for (const key of ["startDate", "endDate"] as const) {
        if (body[key] === undefined && partial) continue;
        const d = new Date(body[key]);
        if (!body[key] || Number.isNaN(d.getTime())) return { error: `${key} is required` };
        data[key] = d;
    }
    if (data.startDate && data.endDate && (data.endDate as Date) < (data.startDate as Date)) {
        return { error: "endDate must be on or after startDate" };
    }
    if (body.giftQty !== undefined) {
        const q = Number(body.giftQty);
        if (!Number.isInteger(q) || q < 1) return { error: "giftQty must be a whole number of 1 or more" };
        data.giftQty = q;
    }
    if (body.active !== undefined) data.active = !!body.active;
    return { data };
}

const giftVariantSelect = { select: { id: true, name: true, price: true, product: { select: { name: true } } } } as const;

/** "Mug" or "Mug (Box of 6)": a gift item as the till and the slips name it. */
const giftName = (v: { name: string; product: { name: string } } | null) =>
    v ? (v.name && v.name.toLowerCase() !== "unit" ? `${v.product.name} (${v.name})` : v.product.name) : null;

const couponInclude = {
    customer: { select: { id: true, name: true, phone: true } },
    giftVariant: giftVariantSelect,
    _count: { select: { sales: true } },
} as const;

/** Prisma unique-violation on code → a readable message. */
const isDuplicateCode = (err: unknown) => (err as { code?: string })?.code === "P2002";

export const listCoupons = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip, q } = getPaginationParams(req);
    const where: any = {};
    if (q) where.OR = [
        { code: { contains: q, mode: "insensitive" } },
        { description: { contains: q, mode: "insensitive" } },
    ];
    try {
        const [rows, total] = await Promise.all([
            prisma.coupon.findMany({ where, skip, take: pageSize, orderBy: { createdAt: "desc" }, include: couponInclude }),
            prisma.coupon.count({ where }),
        ]);
        res.json(createPaginatedResponse(rows, total, page, pageSize));
    } catch {
        res.status(500).json({ error: "Failed to fetch coupons" });
    }
};

export const getCoupon = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id as string);
    try {
        const coupon = await prisma.coupon.findUnique({ where: { id }, include: couponInclude });
        if (!coupon) { res.status(404).json({ error: "Coupon not found" }); return; }
        res.json(coupon);
    } catch {
        res.status(500).json({ error: "Failed to fetch coupon" });
    }
};

export const createCoupon = async (req: Request, res: Response): Promise<void> => {
    const { data, error } = parseCouponBody(req.body, false);
    if (error) { res.status(400).json({ error }); return; }
    try {
        res.status(201).json(await prisma.coupon.create({ data: data as any, include: couponInclude }));
    } catch (err) {
        if (isDuplicateCode(err)) { res.status(400).json({ error: `Coupon code ${data!.code} already exists` }); return; }
        res.status(500).json({ error: "Failed to create coupon" });
    }
};

export const updateCoupon = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id as string);
    const { data, error } = parseCouponBody(req.body, true);
    if (error) { res.status(400).json({ error }); return; }
    try {
        const current = await prisma.coupon.findUnique({ where: { id } });
        if (!current) { res.status(404).json({ error: "Coupon not found" }); return; }
        const type = (data!.discountType as string) ?? current.discountType;
        const value = (data!.discountValue as number) ?? current.discountValue;
        if (type === "PERCENTAGE" && value > 100) { res.status(400).json({ error: "A percentage discount cannot exceed 100" }); return; }
        res.json(await prisma.coupon.update({ where: { id }, data: data as any, include: couponInclude }));
    } catch (err) {
        if (isDuplicateCode(err)) { res.status(400).json({ error: `Coupon code ${data!.code} already exists` }); return; }
        res.status(500).json({ error: "Failed to update coupon" });
    }
};

export const deleteCoupon = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id as string);
    try {
        const used = await prisma.sale.count({ where: { couponId: id } });
        if (used > 0) {
            res.status(409).json({ error: `This coupon is on ${used} sale(s) and can't be deleted. Switch it off instead.` });
            return;
        }
        await prisma.coupon.delete({ where: { id } });
        res.json({ message: "Coupon deleted" });
    } catch {
        res.status(500).json({ error: "Failed to delete coupon" });
    }
};

/**
 * GET /coupons/available?customerId=
 * Coupons the till may apply on its own right now: switched on, in their dates,
 * for anyone or for this customer, with uses left. The till picks the one worth
 * most on the cart (the bill minimum and amount depend on it); the sale re-checks all of it.
 */
export const availableCoupons = async (req: Request, res: Response): Promise<void> => {
    const customerId = req.query.customerId ? Number(req.query.customerId) : null;
    const now = new Date();
    try {
        const coupons = await prisma.coupon.findMany({
            // Coarse date filter; couponRejection applies the exact whole-day rule.
            where: { active: true, endDate: { gte: new Date(now.getTime() - 86_400_000) } },
            include: { giftVariant: giftVariantSelect },
        });
        const ids = coupons.map(c => c.id);
        const [totals, mine] = await Promise.all([
            prisma.sale.groupBy({ by: ["couponId"], where: { couponId: { in: ids } }, _count: { _all: true } }),
            customerId
                ? prisma.sale.groupBy({ by: ["couponId"], where: { couponId: { in: ids }, customerId }, _count: { _all: true } })
                : Promise.resolve([]),
        ]);
        const count = (rows: { couponId: number | null; _count: { _all: number } }[], id: number) =>
            rows.find(r => r.couponId === id)?._count._all ?? 0;
        res.json(
            coupons
                .filter(c => !couponRejection(c, { now, customerId, usage: { total: count(totals, c.id), byCustomer: count(mine, c.id) } }))
                .map(c => ({
                    id: c.id,
                    code: c.code,
                    description: c.description,
                    discountType: c.discountType,
                    discountValue: c.discountValue,
                    maxDiscount: c.maxDiscount,
                    minPurchaseAmount: c.minPurchaseAmount,
                    customerId: c.customerId,
                    perCustomerLimit: c.perCustomerLimit,
                    giftVariantId: c.giftVariant ? c.giftVariantId : null,
                    giftQty: c.giftQty,
                    giftName: giftName(c.giftVariant),
                    // What the gift sells for: lets the till weigh it against money off.
                    giftValue: c.giftVariant ? c.giftVariant.price * c.giftQty : 0,
                }))
        );
    } catch {
        res.status(500).json({ error: "Failed to load coupons" });
    }
};
