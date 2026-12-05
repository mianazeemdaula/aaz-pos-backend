import { Request, Response } from "express";
import { prisma } from "../prisma/prisma";
import { getPaginationParams, createPaginatedResponse } from "../utils/pagination";
import { CapitalValidationError, capitalCashEffect, parseCapitalInput } from "../services/accounts/capital";

const VALID_TYPES = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];

async function computeBalancesForIds(accountIds: number[]): Promise<Map<number, number>> {
    if (accountIds.length === 0) return new Map();

    const [sp, cp, pp, ex, sup, sal, ea, trFrom, trTo, accounts, cap] = await Promise.all([
        prisma.salePayment.groupBy({ by: ["accountId"], where: { accountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.customerPayment.groupBy({ by: ["accountId", "type"], where: { accountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.purchasePayment.groupBy({ by: ["accountId"], where: { accountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.expense.groupBy({ by: ["accountId"], where: { accountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.supplierPayment.groupBy({ by: ["accountId", "type"], where: { accountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.salarySlip.groupBy({ by: ["accountId"], where: { accountId: { in: accountIds }, status: "PAID" }, _sum: { netPayable: true } }),
        prisma.employeeAdvance.groupBy({ by: ["accountId"], where: { accountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.accountTransfer.groupBy({ by: ["fromAccountId"], where: { fromAccountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.accountTransfer.groupBy({ by: ["toAccountId"], where: { toAccountId: { in: accountIds } }, _sum: { amount: true } }),
        prisma.account.findMany({ where: { id: { in: accountIds } }, select: { id: true, openingBalance: true } }),
        prisma.capitalEntry.groupBy({ by: ["accountId", "type"], where: { accountId: { in: accountIds } }, _sum: { amount: true } }),
    ]);

    const balances = new Map<number, number>(accounts.map(a => [a.id, a.openingBalance ?? 0]));

    for (const row of sp) balances.set(row.accountId, (balances.get(row.accountId) ?? 0) + (row._sum.amount ?? 0));
    for (const row of cp) {
        const val = row._sum.amount ?? 0;
        const change = row.type === "SENT" ? -val : val;
        balances.set(row.accountId, (balances.get(row.accountId) ?? 0) + change);
    }
    for (const row of pp) balances.set(row.accountId, (balances.get(row.accountId) ?? 0) - (row._sum.amount ?? 0));
    for (const row of ex) balances.set(row.accountId, (balances.get(row.accountId) ?? 0) - (row._sum.amount ?? 0));
    for (const row of sup) {
        const val = row._sum.amount ?? 0;
        const change = row.type === "RECEIVED" ? val : -val;
        balances.set(row.accountId, (balances.get(row.accountId) ?? 0) + change);
    }
    for (const row of sal) if (row.accountId != null) balances.set(row.accountId, (balances.get(row.accountId) ?? 0) - (row._sum.netPayable ?? 0));
    for (const row of ea) balances.set(row.accountId, (balances.get(row.accountId) ?? 0) - (row._sum.amount ?? 0));
    // Account transfers: subtract from source, add to destination
    for (const row of trFrom) balances.set(row.fromAccountId, (balances.get(row.fromAccountId) ?? 0) - (row._sum.amount ?? 0));
    for (const row of trTo) balances.set(row.toAccountId, (balances.get(row.toAccountId) ?? 0) + (row._sum.amount ?? 0));
    // Owner's capital: investments in, withdrawals out
    for (const row of cap) balances.set(row.accountId, (balances.get(row.accountId) ?? 0) + capitalCashEffect(row.type, row._sum.amount ?? 0));

    return balances;
}

/** Current balance of one account (same rules as the Accounts page). */
export async function computeAccountBalance(accountId: number): Promise<number> {
    return (await computeBalancesForIds([accountId])).get(accountId) ?? 0;
}

export const listAccounts = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip, q } = getPaginationParams(req);
    const where: any = {};
    if (q) {
        where.OR = [
            { name: { contains: q, mode: "insensitive" } },
            { code: { contains: q, mode: "insensitive" } },
        ];
    }
    if (req.query.type) where.type = req.query.type;
    if (req.query.active !== undefined) where.active = req.query.active === "true";

    try {
        const [accounts, total] = await Promise.all([
            prisma.account.findMany({ where, skip, take: pageSize, orderBy: { code: "asc" } }),
            prisma.account.count({ where }),
        ]);
        const balances = await computeBalancesForIds(accounts.map(a => a.id));
        const accountsWithBalance = accounts.map(a => ({ ...a, balance: balances.get(a.id) ?? 0 }));
        res.json(createPaginatedResponse(accountsWithBalance, total, page, pageSize));
    } catch {
        res.status(500).json({ error: "Failed to fetch accounts" });
    }
};

export const getAccount = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    try {
        const account = await prisma.account.findUnique({ where: { id } });
        if (!account) { res.status(404).json({ error: "Account not found" }); return; }
        const balances = await computeBalancesForIds([id]);
        res.json({ ...account, balance: balances.get(id) ?? 0 });
    } catch {
        res.status(500).json({ error: "Failed to fetch account" });
    }
};

const TYPE_PREFIXES: Record<string, string> = {
    ASSET: "1",
    LIABILITY: "2",
    EQUITY: "3",
    INCOME: "4",
    EXPENSE: "5",
};

export async function generateAccountCode(type: string): Promise<string> {
    const prefix = TYPE_PREFIXES[type] || "1";
    const minCodeNum = parseInt(`${prefix}001`, 10);

    const accounts = await prisma.account.findMany({
        where: { type: type as any },
        select: { code: true },
    });

    let maxNum = 0;
    for (const acc of accounts) {
        if (acc.code && acc.code.startsWith(prefix)) {
            const num = parseInt(acc.code, 10);
            if (!isNaN(num) && num > maxNum) {
                maxNum = num;
            }
        }
    }

    let nextNum = maxNum > 0 ? maxNum + 1 : minCodeNum;

    while (true) {
        const codeStr = nextNum.toString();
        const existing = await prisma.account.findUnique({ where: { code: codeStr } });
        if (!existing) {
            return codeStr;
        }
        nextNum++;
    }
}

export const getNextAccountCode = async (req: Request, res: Response): Promise<void> => {
    const type = (req.query.type as string) || "ASSET";
    if (!VALID_TYPES.includes(type)) {
        res.status(400).json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` });
        return;
    }
    try {
        const code = await generateAccountCode(type);
        res.json({ code });
    } catch {
        res.status(500).json({ error: "Failed to generate account code" });
    }
};

export const createAccount = async (req: Request, res: Response): Promise<void> => {
    let { code, name, type, active, openingBalance, balance } = req.body;
    if (!name || !type) {
        res.status(400).json({ error: "name and type are required" });
        return;
    }
    if (!VALID_TYPES.includes(type)) {
        res.status(400).json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` });
        return;
    }
    const obVal = typeof openingBalance === "number" && !isNaN(openingBalance)
        ? openingBalance
        : (typeof balance === "number" && !isNaN(balance) ? balance : (openingBalance != null ? Number(openingBalance) || 0 : 0));

    try {
        if (!code || typeof code !== "string" || !code.trim()) {
            code = await generateAccountCode(type);
        } else {
            code = code.trim();
        }
        const existing = await prisma.account.findUnique({ where: { code } });
        if (existing) { res.status(409).json({ error: "Account code already exists" }); return; }
        const account = await prisma.account.create({ data: { code, name, type, active, openingBalance: obVal } });
        res.status(201).json(account);
    } catch {
        res.status(500).json({ error: "Failed to create account" });
    }
};

export const updateAccount = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    const { code, name, type, active, openingBalance, balance } = req.body;
    if (type && !VALID_TYPES.includes(type)) {
        res.status(400).json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` });
        return;
    }
    const dataToUpdate: any = { code, name, type, active };
    if (openingBalance !== undefined || balance !== undefined) {
        const rawOb = openingBalance !== undefined ? openingBalance : balance;
        dataToUpdate.openingBalance = typeof rawOb === "number" && !isNaN(rawOb) ? rawOb : (rawOb != null ? Number(rawOb) || 0 : 0);
    }
    try {
        if (code) {
            const existing = await prisma.account.findFirst({ where: { code, NOT: { id } } });
            if (existing) { res.status(409).json({ error: "Account code already in use" }); return; }
        }
        const account = await prisma.account.update({ where: { id }, data: dataToUpdate });
        res.json(account);
    } catch {
        res.status(500).json({ error: "Failed to update account" });
    }
};

export const deleteAccount = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.id);
    try {
        await prisma.account.delete({ where: { id } });
        res.json({ message: "Account deleted" });
    } catch {
        res.status(500).json({ error: "Failed to delete account — it may be in use" });
    }
};

// ---- ACCOUNT TRANSFERS ----

export const transferBetweenAccounts = async (req: Request, res: Response): Promise<void> => {
    const fromAccountId = Number(req.body.fromAccountId);
    const toAccountId = Number(req.body.toAccountId);
    const amount = Number(req.body.amount);
    const note = req.body.note ? String(req.body.note).trim() : null;

    if (!fromAccountId || isNaN(fromAccountId) || !toAccountId || isNaN(toAccountId) || !amount || isNaN(amount)) {
        res.status(400).json({ error: "fromAccountId, toAccountId and amount are required and must be valid numbers" });
        return;
    }
    if (fromAccountId === toAccountId) {
        res.status(400).json({ error: "Source and destination accounts must be different" });
        return;
    }
    if (amount <= 0) {
        res.status(400).json({ error: "Amount must be positive" });
        return;
    }
    try {
        const [from, to] = await Promise.all([
            prisma.account.findUnique({ where: { id: fromAccountId } }),
            prisma.account.findUnique({ where: { id: toAccountId } }),
        ]);
        if (!from) { res.status(404).json({ error: "Source account not found" }); return; }
        if (!to) { res.status(404).json({ error: "Destination account not found" }); return; }

        const transfer = await prisma.accountTransfer.create({
            data: { fromAccountId, toAccountId, amount, note },
            include: {
                fromAccount: { select: { id: true, name: true, code: true } },
                toAccount: { select: { id: true, name: true, code: true } },
            },
        });
        res.status(201).json(transfer);
    } catch (error) {
        console.error("Transfer error:", error);
        res.status(500).json({ error: "Failed to create transfer", message: error instanceof Error ? error.message : "Unknown error" });
    }
};

export const listTransfers = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip } = getPaginationParams(req);
    const where: any = {};
    if (req.query.accountId) {
        const accountId = parseInt(req.query.accountId as string);
        where.OR = [{ fromAccountId: accountId }, { toAccountId: accountId }];
    }
    try {
        const [transfers, total] = await Promise.all([
            prisma.accountTransfer.findMany({
                where, skip, take: pageSize,
                orderBy: { createdAt: "desc" },
                include: {
                    fromAccount: { select: { id: true, name: true, code: true } },
                    toAccount: { select: { id: true, name: true, code: true } },
                },
            }),
            prisma.accountTransfer.count({ where }),
        ]);
        res.json(createPaginatedResponse(transfers, total, page, pageSize));
    } catch {
        res.status(500).json({ error: "Failed to fetch transfers" });
    }
};

// ---- OWNER'S CAPITAL ----

const capitalInclude = { account: { select: { id: true, name: true, code: true } } } as const;

/** "Rs 27,140.00" / "−Rs 2,860.00" — matches how the app shows money. */
const rs = (n: number) => `${n < 0 ? "−" : ""}Rs ${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Capital entries, newest first. `?accountId=` narrows to one account. */
export const listCapital = async (req: Request, res: Response): Promise<void> => {
    const { page, pageSize, skip } = getPaginationParams(req);
    const where: any = {};
    if (req.query.accountId) where.accountId = Number(req.query.accountId);
    try {
        const [entries, total, sums] = await Promise.all([
            prisma.capitalEntry.findMany({ where, skip, take: pageSize, orderBy: { date: "desc" }, include: capitalInclude }),
            prisma.capitalEntry.count({ where }),
            prisma.capitalEntry.groupBy({ by: ["type"], where, _sum: { amount: true } }),
        ]);
        const invested = sums.find((s) => s.type === "INVESTMENT")?._sum.amount ?? 0;
        const withdrawn = sums.find((s) => s.type === "WITHDRAWAL")?._sum.amount ?? 0;
        res.json({ ...createPaginatedResponse(entries, total, page, pageSize), totals: { invested, withdrawn, net: invested - withdrawn } });
    } catch {
        res.status(500).json({ error: "Failed to fetch capital entries" });
    }
};

/**
 * Record the owner putting cash into (INVESTMENT) or taking it out of
 * (WITHDRAWAL) a cash or bank account. A withdrawal can't take the account
 * below zero.
 */
export const createCapital = async (req: Request, res: Response): Promise<void> => {
    let input;
    try {
        input = parseCapitalInput(req.body ?? {});
    } catch (e) {
        if (e instanceof CapitalValidationError) { res.status(400).json({ error: e.message }); return; }
        throw e;
    }
    try {
        const account = await prisma.account.findUnique({ where: { id: input.accountId } });
        if (!account) { res.status(404).json({ error: "Account not found" }); return; }
        if (!account.active) { res.status(400).json({ error: `"${account.name}" is inactive` }); return; }
        if (account.type !== "ASSET") {
            res.status(400).json({ error: `Capital goes into a cash or bank account. "${account.name}" is ${account.type}; change it to ASSET or pick another account.` });
            return;
        }
        if (input.type === "WITHDRAWAL") {
            const balance = await computeAccountBalance(account.id);
            if (input.amount > balance + 0.001) {
                res.status(400).json({ error: `"${account.name}" only has ${rs(balance)}; it can't pay out ${rs(input.amount)}.` });
                return;
            }
        }
        const entry = await prisma.capitalEntry.create({
            data: { ...input, userId: req.user?.id ?? null },
            include: capitalInclude,
        });
        res.status(201).json(entry);
    } catch (err) {
        console.error("Error recording capital:", err);
        res.status(500).json({ error: "Failed to record capital" });
    }
};

/** Remove a mistaken entry. Refused if removing an investment would leave the account negative. */
export const deleteCapital = async (req: Request, res: Response): Promise<void> => {
    const id = parseInt(req.params.capitalId);
    if (!Number.isInteger(id)) { res.status(400).json({ error: "Invalid capital entry id" }); return; }
    try {
        const entry = await prisma.capitalEntry.findUnique({ where: { id }, include: capitalInclude });
        if (!entry) { res.status(404).json({ error: "Capital entry not found" }); return; }
        if (entry.type === "INVESTMENT") {
            const balance = await computeAccountBalance(entry.accountId);
            if (balance - entry.amount < -0.001) {
                res.status(409).json({ error: `Removing this would leave "${entry.account.name}" at ${rs(balance - entry.amount)}. The money has already been used.` });
                return;
            }
        }
        await prisma.capitalEntry.delete({ where: { id } });
        res.json({ message: "Capital entry deleted" });
    } catch (err) {
        console.error("Error deleting capital entry:", err);
        res.status(500).json({ error: "Failed to delete capital entry" });
    }
};
