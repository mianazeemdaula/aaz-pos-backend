import { Request, Response } from "express";
import { prisma } from "../prisma/prisma";
import { getPaginationParams, createPaginatedResponse } from "../utils/pagination";
import { computeCustomerBalance, computeAllCustomerBalances, computeRunningBalances } from "../utils/balance";
import { buildPaymentPosting, paymentBalanceEffect, type PaymentPosting } from "../services/payments/payment-postings";
import { manualEntryNote, openingBalanceNote, paymentLedgerNote } from "../utils/ledger-notes";
import { customerLoyalty, issueDueReward, loyaltySummary } from "../services/loyalty/loyalty-repository";

// ---- CUSTOMERS ----

/**
 * One page of customers, highest net spend first. Prisma cannot order by a
 * relation sum, so the matching ids are ranked in memory.
 * shortcut: loads every matching customer id and their spend; move to SQL if customers reach the hundreds of thousands.
 */
async function customersBySpend(where: any, skip: number, take: number) {
    const ids = (await prisma.customer.findMany({ where, select: { id: true } })).map((c) => c.id);
    const sums = await prisma.sale.groupBy({ by: ["customerId"], where: { customerId: { in: ids } }, _sum: { totalAmount: true } });
    const spend = new Map(sums.map((s) => [s.customerId, s._sum.totalAmount ?? 0]));
    const pageIds = ids.sort((a, b) => (spend.get(b) ?? 0) - (spend.get(a) ?? 0) || a - b).slice(skip, skip + take);
    const rows = await prisma.customer.findMany({ where: { id: { in: pageIds } } });
    return pageIds.map((id) => rows.find((r) => r.id === id)!);
}

export const listCustomers = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip, q } = getPaginationParams(req);
    const where: any = {};
    if (q) {
        where.OR = [
            { name: { contains: q, mode: "insensitive" } },
            { phone: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
        ];
    }
    if (req.query.active !== undefined) where.active = req.query.active === "true";
    // "Not seen in N days": bought before, but nothing since the cutoff.
    const inactiveDays = Number(req.query.inactiveDays);
    if (Number.isInteger(inactiveDays) && inactiveDays > 0) {
        const cutoff = new Date(Date.now() - inactiveDays * 86_400_000);
        where.AND = [{ sales: { some: {} } }, { sales: { none: { createdAt: { gte: cutoff } } } }];
    }
    const orderBy: any = req.query.sort === "visits" ? [{ sales: { _count: "desc" } }, { name: "asc" }] : { name: "asc" };
    const bySpend = req.query.sort === "spend";

    try {
        const [customers, total] = await Promise.all([
            bySpend ? customersBySpend(where, skip, pageSize) : prisma.customer.findMany({ where, skip, take: pageSize, orderBy }),
            prisma.customer.count({ where }),
        ]);

        // Compute balances for all customers with ledger entries, then attach
        const balanceMap = await computeAllCustomerBalances();
        
        // Fetch opening balance entries
        const obEntries = await prisma.customerLedger.findMany({
            where: {
                customerId: { in: customers.map(c => c.id) },
                type: 'OPENING_BALANCE'
            }
        });
        const obMap = new Map<number, { amount: number; type: string }>();
        for (const entry of obEntries) {
            const type = entry.credit > 0 ? 'CREDIT' : 'DEBIT';
            obMap.set(entry.customerId, { amount: entry.amount, type });
        }

        const visitStats = await prisma.sale.groupBy({
            by: ["customerId"],
            where: { customerId: { in: customers.map(c => c.id) } },
            _sum: { totalAmount: true },
            _max: { createdAt: true },
        });
        const visitCounts = await prisma.sale.groupBy({
            by: ["customerId"],
            where: { customerId: { in: customers.map(c => c.id) }, totalAmount: { gt: 0 } },
            _count: { _all: true },
        });
        const withBalances = customers.map((c) => {
            const ob = obMap.get(c.id);
            const st = visitStats.find(v => v.customerId === c.id);
            return {
                ...c,
                visits: visitCounts.find(v => v.customerId === c.id)?._count._all ?? 0,
                totalSpend: st?._sum.totalAmount ?? 0,
                lastVisit: st?._max.createdAt ?? null,
                balance: balanceMap.get(c.id) ?? 0,
                openingBalance: ob ? ob.amount : 0,
                openingBalanceType: ob ? ob.type : 'DEBIT',
            };
        });

        res.json(createPaginatedResponse(withBalances, total, page, pageSize));
    } catch {
        res.status(500).json({ error: "Failed to fetch customers" });
    }
};

export const getCustomer = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    try {
        const customer = await prisma.customer.findUnique({
            where: { id },
            include: {
                ledger: { orderBy: { createdAt: "desc" }, take: 20 },
                payments: { orderBy: { createdAt: "desc" }, take: 10 },
            },
        });
        if (!customer) { res.status(404).json({ error: "Customer not found" }); return; }

        const balance = await computeCustomerBalance(id);
        let running = balance;
        const ledgerWithBalances = customer.ledger.map((e, idx) => {
            if (idx > 0) {
                const prev = customer.ledger[idx - 1];
                running -= (prev.debit - prev.credit);
            }
            return { ...e, balance: running };
        });

        const obEntry = await prisma.customerLedger.findFirst({
            where: { customerId: id, type: 'OPENING_BALANCE' }
        });
        const openingBalance = obEntry ? obEntry.amount : 0;
        const openingBalanceType = obEntry && obEntry.credit > 0 ? 'CREDIT' : 'DEBIT';

        res.json({
            ...customer,
            ledger: ledgerWithBalances,
            balance,
            openingBalance,
            openingBalanceType
        });
    } catch {
        res.status(500).json({ error: "Failed to fetch customer" });
    }
};

/** Price lists a customer may default to; empty means no default (the till's MRP). */
const PRICE_TYPES = ["MRP", "Retail", "Wholesale", "Cost"] as const;

/** `undefined` leaves the field alone, `null` clears it; anything else must be a known list. */
function parseDefaultPriceType(v: unknown): string | null | undefined | false {
    if (v === undefined) return undefined;
    if (v === null || v === "") return null;
    return typeof v === "string" && (PRICE_TYPES as readonly string[]).includes(v) ? v : false;
}

export const createCustomer = async (req: Request, res: Response): Promise<void> => {
    const { name, phone, address, email, city, ntn, cnic, creditLimit, openingBalance, openingBalanceType } = req.body;
    if (!name) { res.status(400).json({ error: "name is required" }); return; }
    const defaultPriceType = parseDefaultPriceType(req.body.defaultPriceType);
    if (defaultPriceType === false) { res.status(400).json({ error: `defaultPriceType must be one of ${PRICE_TYPES.join(", ")}` }); return; }
    try {
        const obVal = typeof openingBalance === 'number' && !isNaN(openingBalance) ? openingBalance : (openingBalance != null ? Number(openingBalance) : null);
        if (obVal !== null && obVal !== 0 && !isNaN(obVal)) {
            const customer = await prisma.$transaction(async (tx) => {
                const c = await tx.customer.create({
                    data: { name, phone, address, email, city, ntn, cnic, creditLimit, defaultPriceType },
                });

                let debit = 0;
                let credit = 0;
                if (openingBalanceType) {
                    const typeUpper = String(openingBalanceType).toUpperCase();
                    if (typeUpper === 'CREDIT') {
                        credit = Math.abs(obVal);
                    } else {
                        debit = Math.abs(obVal);
                    }
                } else {
                    debit = obVal > 0 ? obVal : 0;
                    credit = obVal < 0 ? Math.abs(obVal) : 0;
                }

                await tx.customerLedger.create({
                    data: {
                        customerId: c.id,
                        type: 'OPENING_BALANCE',
                        debit,
                        credit,
                        note: openingBalanceNote("customer", debit, credit),
                    },
                });
                return c;
            });
            const balance = await computeCustomerBalance(customer.id);
            res.status(201).json({ ...customer, balance });
        } else {
            const customer = await prisma.customer.create({
                data: { name, phone, address, email, city, ntn, cnic, creditLimit, defaultPriceType },
            });
            res.status(201).json({ ...customer, balance: 0 });
        }
    } catch {
        res.status(500).json({ error: "Failed to create customer" });
    }
};

export const updateCustomer = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    const { name, phone, address, email, city, ntn, cnic, creditLimit, active } = req.body;
    const defaultPriceType = parseDefaultPriceType(req.body.defaultPriceType);
    if (defaultPriceType === false) { res.status(400).json({ error: `defaultPriceType must be one of ${PRICE_TYPES.join(", ")}` }); return; }
    try {
        const customer = await prisma.customer.update({
            where: { id },
            data: { name, phone, address, email, city, ntn, cnic, creditLimit, active, defaultPriceType },
        });

        const balance = await computeCustomerBalance(id);
        res.json({ ...customer, balance });
    } catch (err) {
        console.error("Error updating customer:", err);
        res.status(500).json({ error: "Failed to update customer" });
    }
};

export const deleteCustomer = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    try {
        await prisma.customer.delete({ where: { id } });
        res.json({ message: "Customer deleted" });
    } catch {
        res.status(500).json({ error: "Failed to delete customer — it may be in use" });
    }
};

// ---- CUSTOMER LEDGER ----

export const listCustomerLedger = async (req: Request, res: Response): Promise<void> => {
    const customerId = parseInt(req.params.id);
    const { page, pageSize, skip } = getPaginationParams(req);
    try {
        const [entries, total] = await Promise.all([
            prisma.customerLedger.findMany({
                where: { customerId },
                skip, take: pageSize,
                orderBy: { createdAt: "desc" },
            }),
            prisma.customerLedger.count({ where: { customerId } }),
        ]);

        let running = 0;
        if (entries.length > 0) {
            const agg = await prisma.customerLedger.aggregate({
                where: {
                    customerId,
                    createdAt: { lte: entries[0].createdAt },
                },
                _sum: { debit: true, credit: true },
            });
            running = (agg._sum.debit ?? 0) - (agg._sum.credit ?? 0);
        }

        const withBalances = entries.map((e, idx) => {
            if (idx > 0) {
                const prev = entries[idx - 1];
                running -= (prev.debit - prev.credit);
            }
            return { ...e, balance: running };
        });

        res.json(createPaginatedResponse(withBalances, total, page, pageSize));
    } catch {
        res.status(500).json({ error: "Failed to fetch customer ledger" });
    }
};

export const createCustomerLedgerEntry = async (req: Request, res: Response): Promise<void> => {
    const customerId = parseInt(req.params.id);
    const { type, amount, debit, credit, note, reference, referenceId } = req.body;
    const VALID_TYPES = ["SALE", "PAYMENT", "SALE_RETURN", "REFUND", "ADJUSTMENT_DR", "ADJUSTMENT_CR", "OPENING_BALANCE"];
    if (!type || (!amount && !debit && !credit)) { res.status(400).json({ error: "type and amount (or debit/credit) are required" }); return; }
    if (!VALID_TYPES.includes(type)) {
        res.status(400).json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` });
        return;
    }
    try {
        const customer = await prisma.customer.findUnique({ where: { id: customerId } });
        if (!customer) { res.status(404).json({ error: "Customer not found" }); return; }

        const CREDIT_TYPES = ["PAYMENT", "SALE_RETURN", "REFUND", "ADJUSTMENT_CR"];
        const isCredit = CREDIT_TYPES.includes(type);
        const absAmount = Math.abs(amount || debit || credit || 0);
        const entryDebit = debit ? Math.abs(debit) : (isCredit ? 0 : absAmount);
        const entryCredit = credit ? Math.abs(credit) : (isCredit ? absAmount : 0);

        const entry = await prisma.customerLedger.create({
            data: {
                customerId, type, amount: absAmount, debit: entryDebit, credit: entryCredit, reference, referenceId,
                note: manualEntryNote(type, entryDebit, entryCredit, reference, note),
            },
        });
        res.status(201).json(entry);
    } catch {
        res.status(500).json({ error: "Failed to create ledger entry" });
    }
};

// ---- CUSTOMER PAYMENTS ----

export const listCustomerPayments = async (req: Request, res: Response): Promise<void> => {
    const customerId = parseInt(req.params.id);
    const { page, pageSize, skip } = getPaginationParams(req);
    try {
        const [payments, total] = await Promise.all([
            prisma.customerPayment.findMany({
                where: { customerId },
                skip, take: pageSize,
                orderBy: { createdAt: "desc" },
                include: { account: true },
            }),
            prisma.customerPayment.count({ where: { customerId } }),
        ]);
        const enriched = await Promise.all(
            payments.map(p => enrichPaymentWithCustomerBalances(p))
        );
        res.json(createPaginatedResponse(enriched, total, page, pageSize));
    } catch {
        res.status(500).json({ error: "Failed to fetch payments" });
    }
};

export const listAllCustomerPayments = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip } = getPaginationParams(req);
    try {
        const [payments, total] = await Promise.all([
            prisma.customerPayment.findMany({
                skip, take: pageSize,
                orderBy: { createdAt: "desc" },
                include: { account: true, customer: true },
            }),
            prisma.customerPayment.count(),
        ]);
        const enriched = await Promise.all(
            payments.map(p => enrichPaymentWithCustomerBalances(p))
        );
        res.json(createPaginatedResponse(enriched, total, page, pageSize));
    } catch (err) {
        console.error("Error fetching all customer payments:", err);
        res.status(500).json({ error: "Failed to fetch payments" });
    }
};

export const createCustomerPayment = async (req: Request, res: Response): Promise<void> => {
    const customerId = parseInt(req.params.id);
    const { amount: rawAmount, accountId, note, date, type } = req.body;
    if (rawAmount === undefined || rawAmount === null || rawAmount === "" || !accountId) {
        res.status(400).json({ error: "amount and accountId are required" });
        return;
    }
    let posting: PaymentPosting;
    try {
        posting = buildPaymentPosting("customer", rawAmount, type);
    } catch (e) {
        res.status(400).json({ error: (e as Error).message });
        return;
    }
    try {
        const customer = await prisma.customer.findUnique({ where: { id: customerId } });
        if (!customer) { res.status(404).json({ error: "Customer not found" }); return; }

        let paymentDate = new Date();
        if (date) {
            const d = new Date(date);
            if (!isNaN(d.getTime())) {
                if (typeof date === 'string' && date.length === 10) {
                    const now = new Date();
                    d.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
                }
                paymentDate = d;
            }
        }
        const payment = await prisma.$transaction(async (tx) => {
            const createdPayment = await tx.customerPayment.create({
                data: { customerId, amount: posting.amount, type: posting.type, accountId, note, date: paymentDate },
                include: { account: true },
            });
            await tx.customerLedger.create({
                data: {
                    customerId,
                    type: posting.ledgerType,
                    amount: posting.amount,
                    debit: posting.debit,
                    credit: posting.credit,
                    note: paymentLedgerNote({
                        party: "customer",
                        paymentId: createdPayment.id,
                        amount: posting.amount,
                        isRefund: posting.isRefund,
                        account: createdPayment.account,
                        userNote: note,
                    }),
                    referenceId: createdPayment.id,
                    reference: `PMT-${createdPayment.id}`,
                },
            });
            return createdPayment;
        });
        const enriched = await enrichPaymentWithCustomerBalances(payment);
        res.status(201).json(enriched);
    } catch (err) {
        console.error("Error creating customer payment:", err);
        res.status(500).json({ error: "Failed to create payment" });
    }
};

async function enrichPaymentWithCustomerBalances(payment: any) {
    if (!payment || !payment.customerId) return payment;

    // Find the ledger entry for this payment
    const ledgerEntry = await prisma.customerLedger.findFirst({
        where: {
            customerId: payment.customerId,
            referenceId: payment.id,
            type: { in: ["PAYMENT", "REFUND"] }
        }
    });

    let previousBalance = 0;
    let newBalance = 0;

    if (ledgerEntry) {
        // Sum of all debits/credits created BEFORE or EQUAL to this ledger entry (to get newBalance)
        const aggUpto = await prisma.customerLedger.aggregate({
            where: {
                customerId: payment.customerId,
                id: { lte: ledgerEntry.id }
            },
            _sum: { debit: true, credit: true }
        });
        newBalance = (aggUpto._sum.debit ?? 0) - (aggUpto._sum.credit ?? 0);
        previousBalance = newBalance - (ledgerEntry.debit - ledgerEntry.credit);
    } else {
        // Fallback: sum before/after the payment creation date
        const aggUpto = await prisma.customerLedger.aggregate({
            where: {
                customerId: payment.customerId,
                createdAt: { lte: payment.createdAt }
            },
            _sum: { debit: true, credit: true }
        });
        newBalance = (aggUpto._sum.debit ?? 0) - (aggUpto._sum.credit ?? 0);
        
        previousBalance = newBalance - paymentBalanceEffect("customer", payment.type, payment.amount);
    }

    // Attach to payment
    payment.previousBalance = previousBalance;
    payment.newBalance = newBalance;

    return payment;
}

export const getCustomerLoyalty = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) { res.status(400).json({ error: "Invalid customer id" }); return; }
    try {
        // Picks up a reward whose issue failed after an earlier sale, so the till can apply it now.
        await issueDueReward(id).catch((err) => console.error("Loyalty reward retry failed:", err));
        res.json(await customerLoyalty(id));
    } catch (err) {
        console.error("Failed to load customer loyalty:", err);
        res.status(500).json({ error: "Failed to load loyalty" });
    }
};

/** ?from=YYYY-MM-DD&to=YYYY-MM-DD, default the last 30 days. */
export const getLoyaltySummary = async (req: Request, res: Response): Promise<void> => {
    const to = req.query.to ? new Date(`${req.query.to}T23:59:59.999`) : new Date();
    const from = req.query.from ? new Date(`${req.query.from}T00:00:00.000`) : new Date(to.getTime() - 30 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) { res.status(400).json({ error: "Invalid date" }); return; }
    try {
        res.json(await loyaltySummary(from, to));
    } catch (err) {
        console.error("Failed to load loyalty summary:", err);
        res.status(500).json({ error: "Failed to load loyalty summary" });
    }
};
