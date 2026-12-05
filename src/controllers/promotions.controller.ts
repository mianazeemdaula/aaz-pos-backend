import { Request, Response } from "express";
import { prisma } from "../prisma/prisma";
import { getPaginationParams, createPaginatedResponse } from "../utils/pagination";
import { activePromotionWhere } from "../utils/promotion-dates";
import { loadIsRepeatCustomer } from "../services/sales/sale-repository";

/** A percentage must be 0-100 and any discount must be positive. Returns an error message or null. */
function discountValueError(discountType: unknown, discountValue: unknown): string | null {
    if (discountValue === undefined) return null;
    const v = Number(discountValue);
    if (!Number.isFinite(v) || v <= 0) return "discountValue must be greater than 0";
    if (discountType === "PERCENTAGE" && v > 100) return "A percentage discount cannot exceed 100";
    return null;
}

export const listPromotions = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip, q } = getPaginationParams(req);
    const where: any = {};
    if (q) where.name = { contains: q, mode: "insensitive" };
    if (req.query.active !== undefined) where.active = req.query.active === "true";

    try {
        const [promotions, total] = await Promise.all([
            prisma.promotion.findMany({
                where, skip, take: pageSize,
                orderBy: { startDate: "desc" },
                include: { promotionItems: { include: { variant: { include: { product: true } } } } },
            }),
            prisma.promotion.count({ where }),
        ]);
        res.json(createPaginatedResponse(promotions, total, page, pageSize));
    } catch {
        res.status(500).json({ error: "Failed to fetch promotions" });
    }
};

export const getPromotion = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    try {
        const promotion = await prisma.promotion.findUnique({
            where: { id },
            include: { promotionItems: { include: { variant: { include: { product: true } } } } },
        });
        if (!promotion) { res.status(404).json({ error: "Promotion not found" }); return; }
        res.json(promotion);
    } catch {
        res.status(500).json({ error: "Failed to fetch promotion" });
    }
};

export const createPromotion = async (req: Request, res: Response): Promise<void> => {
    const { name, description, startDate, endDate, discountType, discountValue, conditionType, minPurchaseAmount, active, variantIds } = req.body;
    const VALID_DISCOUNT_TYPES = ["PERCENTAGE", "FIXED_AMOUNT"];
    const VALID_CONDITIONS = ["ALL_CUSTOMERS", "MINIMUM_PURCHASE", "REPEAT_CUSTOMERS", "PRODUCT_SPECIFIC"];

    if (!name || !startDate || !endDate || !discountType || discountValue === undefined || !conditionType) {
        res.status(400).json({ error: "name, startDate, endDate, discountType, discountValue and conditionType are required" });
        return;
    }
    if (!VALID_DISCOUNT_TYPES.includes(discountType)) {
        res.status(400).json({ error: `discountType must be one of: ${VALID_DISCOUNT_TYPES.join(", ")}` });
        return;
    }
    if (!VALID_CONDITIONS.includes(conditionType)) {
        res.status(400).json({ error: `conditionType must be one of: ${VALID_CONDITIONS.join(", ")}` });
        return;
    }

    const valueError = discountValueError(discountType, discountValue);
    if (valueError) { res.status(400).json({ error: valueError }); return; }

    try {
        const promotion = await prisma.promotion.create({
            data: {
                name, description, discountType, discountValue, conditionType,
                minPurchaseAmount, active: active ?? true,
                startDate: new Date(startDate),
                endDate: new Date(endDate),
                promotionItems: variantIds?.length ? {
                    create: variantIds.map((variantId: number) => ({ variantId })),
                } : undefined,
            },
            include: { promotionItems: { include: { variant: true } } },
        });
        res.status(201).json(promotion);
    } catch {
        res.status(500).json({ error: "Failed to create promotion" });
    }
};

export const updatePromotion = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    const { name, description, startDate, endDate, discountType, discountValue, conditionType, minPurchaseAmount, active, variantIds } = req.body;
    if (discountValue !== undefined) {
        const current = discountType ?? (await prisma.promotion.findUnique({ where: { id }, select: { discountType: true } }))?.discountType;
        const valueError = discountValueError(current, discountValue);
        if (valueError) { res.status(400).json({ error: valueError }); return; }
    }
    try {
        const promotion = await prisma.$transaction(async (tx) => {
            const updated = await tx.promotion.update({
                where: { id },
                data: {
                    name, description, discountType, discountValue, conditionType,
                    minPurchaseAmount, active,
                    startDate: startDate ? new Date(startDate) : undefined,
                    endDate: endDate ? new Date(endDate) : undefined,
                },
            });
            if (Array.isArray(variantIds)) {
                await tx.promotionItems.deleteMany({ where: { promotionId: id } });
                if (variantIds.length > 0) {
                    await tx.promotionItems.createMany({
                        data: variantIds.map((variantId: number) => ({ promotionId: id, variantId })),
                    });
                }
            }
            return tx.promotion.findUnique({
                where: { id: updated.id },
                include: { promotionItems: { include: { variant: { include: { product: true } } } } },
            });
        });
        res.json(promotion);
    } catch {
        res.status(500).json({ error: "Failed to update promotion" });
    }
};

export const deletePromotion = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    try {
        await prisma.promotion.delete({ where: { id } });
        res.json({ message: "Promotion deleted" });
    } catch {
        res.status(500).json({ error: "Failed to delete promotion" });
    }
};

/**
 * Promotions running today, for the till. `?customerId=` drops REPEAT_CUSTOMERS
 * promotions the customer does not qualify for (and they never apply to a
 * walk-in), so the till can price the cart exactly as the server will.
 */
export const getActivePromotions = async (req: Request, res: Response): Promise<void> => {
    const customerId = Number(req.query.customerId);
    try {
        const [promotions, isRepeat] = await Promise.all([
            prisma.promotion.findMany({
                where: activePromotionWhere(new Date()),
                include: { promotionItems: { select: { variantId: true } } },
            }),
            Number.isInteger(customerId) && customerId > 0 ? loadIsRepeatCustomer(customerId) : Promise.resolve(false),
        ]);
        res.json(promotions.filter(p => p.conditionType !== "REPEAT_CUSTOMERS" || isRepeat));
    } catch {
        res.status(500).json({ error: "Failed to fetch active promotions" });
    }
};
