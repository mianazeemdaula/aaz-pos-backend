import { Request, Response } from "express";
import { prisma } from "../prisma/prisma";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { invalidateAccessProfile } from "../services/auth";
import {
    dumpDatabase, restoreDump, detectBackupKind, backupStatus,
    listDirectories, ensureBackupDir, backupToDirectory, latestBackup,
    type DumpFormat,
} from "../utils/pgBackup";

const SETTINGS_FILE = path.join(process.cwd(), "settings.dat");
const SETTINGS_FILE_LEGACY = path.join(process.cwd(), "settings.json");

// AES-256-GCM encryption for company info at rest
const ENC_ALGORITHM = "aes-256-gcm";
const ENC_KEY = crypto.scryptSync("aaz-pos-company-settings-key", "aaz-salt-2024", 32);

function encryptData(data: string): string {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(ENC_ALGORITHM, ENC_KEY, iv);
    let encrypted = cipher.update(data, "utf8", "hex");
    encrypted += cipher.final("hex");
    const tag = cipher.getAuthTag().toString("hex");
    return iv.toString("hex") + ":" + tag + ":" + encrypted;
}

function decryptData(encrypted: string): string {
    const [ivHex, tagHex, data] = encrypted.split(":");
    const iv = Buffer.from(ivHex, "hex");
    const tag = Buffer.from(tagHex, "hex");
    const decipher = crypto.createDecipheriv(ENC_ALGORITHM, ENC_KEY, iv);
    decipher.setAuthTag(tag);
    let decrypted = decipher.update(data, "hex", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted;
}

const DEFAULT_SETTINGS: Record<string, unknown> = {
    businessName: "Aazify POS",
    address: "",
    phone: "",
    ntn: "",
    strn: "",
    currency: "PKR",
    defaultTaxRate: 0,
    invoiceNote: "",
    invoiceNoteUrdu: "",
    invoiceLanguage: "en", // "en" | "ur": sale invoice print language
    luckyDrawCopies: 1, // lucky-draw slips printed per entry a coupon sale earns
    luckyDrawCut: true, // cut the paper between the invoice and each slip
    invoiceQrCodes: [], // [{ label, data }]: QR codes at the foot of sale invoices (payment, social media)
};

let settingsCache: Record<string, any> = { ...DEFAULT_SETTINGS };

export async function loadSettingsFromDb(): Promise<Record<string, any>> {
    try {
        const settings = await prisma.setting.findMany({
            where: { key: { startsWith: "company." } }
        });
        const companySettings: Record<string, any> = { ...DEFAULT_SETTINGS };
        for (const s of settings) {
            const shortKey = s.key.replace("company.", "");
            if (s.type === "boolean") companySettings[shortKey] = s.value === "true";
            else if (s.type === "number") companySettings[shortKey] = Number(s.value);
            else if (s.type === "json") {
                try { companySettings[shortKey] = JSON.parse(s.value); } catch { companySettings[shortKey] = s.value; }
            }
            else companySettings[shortKey] = s.value;
        }
        settingsCache = companySettings;
        return settingsCache;
    } catch (err) {
        console.error("Failed to load settings from DB:", err);
        return settingsCache;
    }
}

export async function initializeCompanySettings(): Promise<void> {
    try {
        // Check if there is data on disk
        let legacyData: Record<string, any> | null = null;
        if (fs.existsSync(SETTINGS_FILE)) {
            try {
                const raw = fs.readFileSync(SETTINGS_FILE, "utf-8");
                legacyData = JSON.parse(decryptData(raw));
            } catch (err) {
                console.error("Failed to decrypt settings.dat:", err);
            }
        } else if (fs.existsSync(SETTINGS_FILE_LEGACY)) {
            try {
                legacyData = JSON.parse(fs.readFileSync(SETTINGS_FILE_LEGACY, "utf-8"));
            } catch (err) {
                console.error("Failed to parse settings.json:", err);
            }
        }

        // If legacy data was read, import it to DB
        if (legacyData) {
            for (const [key, value] of Object.entries(legacyData)) {
                const fullKey = `company.${key}`;
                const strValue = typeof value === "object" ? JSON.stringify(value) : String(value);
                const type = typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : typeof value === "object" ? "json" : "string";
                await prisma.setting.upsert({
                    where: { key: fullKey },
                    create: { key: fullKey, value: strValue, type },
                    update: { value: strValue, type }
                });
            }
            // Delete the local files to finish migration
            if (fs.existsSync(SETTINGS_FILE)) {
                fs.unlinkSync(SETTINGS_FILE);
            }
            if (fs.existsSync(SETTINGS_FILE_LEGACY)) {
                fs.unlinkSync(SETTINGS_FILE_LEGACY);
            }
            console.log("Migrated company settings from files to DB.");
        } else {
            // Check if DB already has company settings, if not initialize with defaults
            const count = await prisma.setting.count({
                where: { key: { startsWith: "company." } }
            });
            if (count === 0) {
                for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
                    const fullKey = `company.${key}`;
                    const strValue = String(value);
                    const type = typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string";
                    await prisma.setting.create({
                        data: { key: fullKey, value: strValue, type }
                    });
                }
                console.log("Initialized DB with default company settings.");
            }
        }

        // Populate the cache from DB
        await loadSettingsFromDb();
    } catch (err) {
        console.error("Error in initializeCompanySettings:", err);
        // Fallback: load default settings to cache
        settingsCache = { ...DEFAULT_SETTINGS };
    }
}

export function readSettings(): Record<string, unknown> {
    return settingsCache;
}

export const getSettings = (_req: Request, res: Response): void => {
    res.json(readSettings());
};

export const updateSettings = async (req: Request, res: Response): Promise<void> => {
    try {
        const current = readSettings();
        const updated = { ...current, ...req.body };
        
        for (const [key, value] of Object.entries(updated)) {
            const fullKey = `company.${key}`;
            const strValue = typeof value === "object" ? JSON.stringify(value) : String(value);
            const type = typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : typeof value === "object" ? "json" : "string";
            await prisma.setting.upsert({
                where: { key: fullKey },
                create: { key: fullKey, value: strValue, type },
                update: { value: strValue, type }
            });
        }
        
        await loadSettingsFromDb();
        res.json(readSettings());
    } catch (err) {
        console.error("Failed to update company settings:", err);
        res.status(500).json({ error: "Failed to update company settings" });
    }
};


// ─── Business Logo ────────────────────────────────────────────────────────────

const LOGO_DIR = path.join(process.cwd(), "uploads", "logo");
/** The logo uploaded from Settings → Company; PDF reports print it in their header. */
export const LOGO_PATH = path.join(LOGO_DIR, "logo.png");

export const uploadLogo = (req: Request, res: Response): void => {
    if (!req.file) { res.status(400).json({ error: "No file uploaded" }); return; }
    try {
        fs.mkdirSync(LOGO_DIR, { recursive: true });
        fs.writeFileSync(LOGO_PATH, req.file.buffer);
        res.json({ url: "/uploads/logo/logo.png" });
    } catch {
        res.status(500).json({ error: "Failed to save logo" });
    }
};

export const getLogo = (_req: Request, res: Response): void => {
    if (!fs.existsSync(LOGO_PATH)) { res.status(404).json({ error: "No logo uploaded" }); return; }
    try {
        const base64 = fs.readFileSync(LOGO_PATH).toString("base64");
        res.json({ base64 });
    } catch {
        res.status(500).json({ error: "Failed to read logo" });
    }
};

export const deleteLogo = (_req: Request, res: Response): void => {
    try {
        if (fs.existsSync(LOGO_PATH)) {
            fs.unlinkSync(LOGO_PATH);
        }
        res.json({ message: "Logo removed successfully" });
    } catch (err) {
        console.error("Delete logo error:", err);
        res.status(500).json({ error: "Failed to remove logo" });
    }
};

// ─── App Settings (DB-stored key/value) ──────────────────────────────────────

export const getAppSettings = async (_req: Request, res: Response): Promise<void> => {
    try {
        const settings = await prisma.setting.findMany({
            where: { key: { not: { startsWith: "user." } } },
        });
        const map: Record<string, unknown> = {};
        for (const s of settings) {
            if (s.type === "boolean") map[s.key] = s.value === "true";
            else if (s.type === "number") map[s.key] = Number(s.value);
            else if (s.type === "json") { try { map[s.key] = JSON.parse(s.value); } catch { map[s.key] = s.value; } }
            else map[s.key] = s.value;
        }
        res.json(map);
    } catch {
        res.status(500).json({ error: "Failed to fetch app settings" });
    }
};

export const updateAppSettings = async (req: Request, res: Response): Promise<void> => {
    const entries = req.body as Record<string, unknown>;
    if (!entries || typeof entries !== "object") {
        res.status(400).json({ error: "Body must be an object of key-value pairs" });
        return;
    }
    try {
        for (const [key, value] of Object.entries(entries)) {
            const strValue = String(value);
            const type = typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string";
            await prisma.setting.upsert({
                where: { key },
                create: { key, value: strValue, type },
                update: { value: strValue, type },
            });
        }
        // Return all app settings after update (excluding user-scoped)
        const settings = await prisma.setting.findMany({
            where: { key: { not: { startsWith: "user." } } },
        });
        const map: Record<string, unknown> = {};
        for (const s of settings) {
            if (s.type === "boolean") map[s.key] = s.value === "true";
            else if (s.type === "number") map[s.key] = Number(s.value);
            else map[s.key] = s.value;
        }
        res.json(map);
    } catch {
        res.status(500).json({ error: "Failed to update app settings" });
    }
};

// ─── Per-User Settings ───────────────────────────────────────────────────────

export const getUserSettings = async (req: Request, res: Response): Promise<void> => {
    const userId = parseInt(req.params.userId);
    if (isNaN(userId)) { res.status(400).json({ error: "Invalid user ID" }); return; }
    try {
        const prefix = `user.${userId}.`;
        const settings = await prisma.setting.findMany({ where: { key: { startsWith: prefix } } });
        const map: Record<string, unknown> = {};
        for (const s of settings) {
            const shortKey = s.key.replace(prefix, "");
            if (s.type === "boolean") map[shortKey] = s.value === "true";
            else if (s.type === "number") map[shortKey] = Number(s.value);
            else map[shortKey] = s.value;
        }
        res.json(map);
    } catch {
        res.status(500).json({ error: "Failed to fetch user settings" });
    }
};

export const updateUserSettings = async (req: Request, res: Response): Promise<void> => {
    const userId = parseInt(req.params.userId);
    if (isNaN(userId)) { res.status(400).json({ error: "Invalid user ID" }); return; }
    const entries = req.body as Record<string, unknown>;
    if (!entries || typeof entries !== "object") {
        res.status(400).json({ error: "Body must be an object of key-value pairs" });
        return;
    }
    try {
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) { res.status(404).json({ error: "User not found" }); return; }
        const prefix = `user.${userId}.`;
        for (const [key, value] of Object.entries(entries)) {
            const fullKey = `${prefix}${key}`;
            const strValue = String(value);
            const type = typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string";
            await prisma.setting.upsert({
                where: { key: fullKey },
                create: { key: fullKey, value: strValue, type },
                update: { value: strValue, type },
            });
        }
        // Permissions live in these keys — drop the cached access profile so a
        // grant or a revoke takes effect on the very next request.
        invalidateAccessProfile(userId);

        // Return updated user settings
        const settings = await prisma.setting.findMany({ where: { key: { startsWith: prefix } } });
        const map: Record<string, unknown> = {};
        for (const s of settings) {
            const shortKey = s.key.replace(prefix, "");
            if (s.type === "boolean") map[shortKey] = s.value === "true";
            else map[shortKey] = s.value;
        }
        res.json(map);
    } catch {
        res.status(500).json({ error: "Failed to update user settings" });
    }
};

// ─── All Users Settings (bulk) ───────────────────────────────────────────────

export const getAllUsersSettings = async (_req: Request, res: Response): Promise<void> => {
    try {
        const settings = await prisma.setting.findMany({ where: { key: { startsWith: "user." } } });
        const result: Record<number, Record<string, unknown>> = {};
        for (const s of settings) {
            const match = s.key.match(/^user\.(\d+)\.(.+)$/);
            if (!match) continue;
            const uid = parseInt(match[1]);
            const shortKey = match[2];
            if (!result[uid]) result[uid] = {};
            if (s.type === "boolean") result[uid][shortKey] = s.value === "true";
            else if (s.type === "number") result[uid][shortKey] = Number(s.value);
            else result[uid][shortKey] = s.value;
        }
        res.json(result);
    } catch {
        res.status(500).json({ error: "Failed to fetch users settings" });
    }
};

// ─── Backup ──────────────────────────────────────────────────────────────────

/**
 * Download a native PostgreSQL backup produced by pg_dump.
 *
 * `?format=custom` (default) yields a compressed pg_restore archive;
 * `?format=plain` yields a self-contained .sql script for psql.
 */
export const backupDatabase = async (req: Request, res: Response): Promise<void> => {
    const format: DumpFormat = req.query.format === "plain" ? "plain" : "custom";
    let dump: Awaited<ReturnType<typeof dumpDatabase>> | undefined;

    try {
        dump = await dumpDatabase(format);
    } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : "Backup failed" });
        return;
    }

    res.setHeader("Content-Disposition", `attachment; filename="${dump.filename}"`);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(dump.bytes));

    const cleanup = () => { fs.promises.rm(dump!.filePath, { force: true }).catch(() => { }); };
    res.sendFile(dump.filePath, err => {
        cleanup();
        if (err && !res.headersSent) {
            res.status(500).json({ error: "Failed to send backup file" });
        }
    });
};

/** Whether pg_dump/pg_restore are usable on this machine. */
export const getBackupStatus = async (_req: Request, res: Response): Promise<void> => {
    const status = await backupStatus();
    const dir = String((await getSetting("backupDir")) ?? "");
    res.json({
        ...status,
        backupDir: dir,
        lastBackup: dir ? await latestBackup(dir) : null,
    });
};

/** Read one app setting straight from the DB. */
async function getSetting(key: string): Promise<unknown> {
    const row = await prisma.setting.findUnique({ where: { key } });
    if (!row) return undefined;
    if (row.type === "boolean") return row.value === "true";
    if (row.type === "number") return Number(row.value);
    return row.value;
}

/**
 * Browse the server's filesystem so the backup folder can be picked in the UI.
 * Directory names only — nothing is read from the files themselves.
 */
export const browseDirectories = async (req: Request, res: Response): Promise<void> => {
    try {
        res.json(await listDirectories(req.query.path ? String(req.query.path) : undefined));
    } catch (error) {
        res.status(400).json({
            error: error instanceof Error ? error.message : "Cannot read that folder",
        });
    }
};

/**
 * Run a backup into the configured folder and prune old ones.
 * Used by the "Backup now" button and by the automatic backup on app close.
 */
export const runDirectoryBackup = async (req: Request, res: Response): Promise<void> => {
    try {
        const dir = String(req.body?.directory ?? (await getSetting("backupDir")) ?? "").trim();
        if (!dir) {
            res.status(400).json({ error: "No backup folder configured" });
            return;
        }

        const format: DumpFormat = (req.body?.format ?? (await getSetting("backupFormat"))) === "plain"
            ? "plain"
            : "custom";
        const keepSetting = Number(req.body?.keep ?? (await getSetting("backupKeep")));
        const keep = Number.isFinite(keepSetting) && keepSetting > 0 ? keepSetting : 30;

        const result = await backupToDirectory(dir, format, keep);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : "Backup failed" });
    }
};

/** Check a folder before it is saved as the backup location. */
export const validateBackupDir = async (req: Request, res: Response): Promise<void> => {
    const dir = String(req.body?.directory ?? "").trim();
    if (!dir) {
        res.status(400).json({ error: "No folder provided" });
        return;
    }
    try {
        const resolved = await ensureBackupDir(dir);
        res.json({ ok: true, path: resolved, lastBackup: await latestBackup(resolved) });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Folder is not usable" });
    }
};

/** Legacy JSON export, kept for exporting data without the Postgres client tools. */
export const backupDatabaseJson = async (_req: Request, res: Response): Promise<void> => {
    try {
        const [
            users, accounts, customers, customerLedger, customerPayments,
            suppliers, supplierLedger, supplierPayments,
            categories, brands, products, productVariants,
            sales, saleItems, salePayments,
            purchases, purchaseItems, purchasePayments,
            employees, employeeLedger, salarySlips, employeeAdvances,
            expenses, stockMovements, heldSales, heldPurchases,
            packages, packageItems, promotions, promotionItems,
            advanceBookings, advanceBookingItems,
            accountTransfers, capitalEntries, stockAudits, stockAuditItems,
        ] = await Promise.all([
            prisma.user.findMany(),
            prisma.account.findMany(),
            prisma.customer.findMany(),
            prisma.customerLedger.findMany(),
            prisma.customerPayment.findMany(),
            prisma.supplier.findMany(),
            prisma.supplierLedger.findMany(),
            prisma.supplierPayment.findMany(),
            prisma.category.findMany(),
            prisma.brand.findMany(),
            prisma.product.findMany(),
            prisma.productVariant.findMany(),
            prisma.sale.findMany(),
            prisma.saleItem.findMany(),
            prisma.salePayment.findMany(),
            prisma.purchase.findMany(),
            prisma.purchaseItem.findMany(),
            prisma.purchasePayment.findMany(),
            prisma.employee.findMany(),
            prisma.employeeLedger.findMany(),
            prisma.salarySlip.findMany(),
            prisma.employeeAdvance.findMany(),
            prisma.expense.findMany(),
            prisma.stockMovement.findMany(),
            prisma.heldSale.findMany(),
            prisma.heldPurchase.findMany(),
            prisma.package.findMany(),
            prisma.packageItem.findMany(),
            prisma.promotion.findMany(),
            prisma.promotionItems.findMany(),
            prisma.advanceBooking.findMany(),
            prisma.advanceBookingItems.findMany(),
            prisma.accountTransfer.findMany(),
            prisma.capitalEntry.findMany(),
            prisma.stockAudit.findMany(),
            prisma.stockAuditItem.findMany(),
        ]);

        const backup = {
            version: 1,
            exportedAt: new Date().toISOString(),
            settings: readSettings(),
            data: {
                users, accounts, customers, customerLedger, customerPayments,
                suppliers, supplierLedger, supplierPayments,
                categories, brands, products, productVariants,
                sales, saleItems, salePayments,
                purchases, purchaseItems, purchasePayments,
                employees, employeeLedger, salarySlips, employeeAdvances,
                expenses, stockMovements, heldSales, heldPurchases,
                packages, packageItems, promotions, promotionItems,
                advanceBookings, advanceBookingItems,
                accountTransfers, capitalEntries, stockAudits, stockAuditItems,
            },
        };

        const filename = `pos-backup-${new Date().toISOString().slice(0, 10)}.json`;
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("Content-Type", "application/json");
        res.json(backup);
    } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : "Backup failed" });
    }
};

// ─── Restore ─────────────────────────────────────────────────────────────────

/**
 * Restore from an uploaded backup file.
 *
 * pg_dump archives (custom or plain) are handed to pg_restore/psql; JSON files
 * from older versions of the app still go through the row-by-row importer.
 */
export const restoreDatabase = async (req: Request, res: Response): Promise<void> => {
    const file = (req as Request & { file?: { path: string; originalname: string } }).file;

    if (!file) {
        res.status(400).json({ error: "No backup file uploaded" });
        return;
    }

    try {
        const kind = await detectBackupKind(file.path);

        if (kind === "custom" || kind === "plain") {
            const warnings = await restoreDump(file.path, kind);
            await loadSettingsFromDb();
            res.json({
                message: `Database restored from ${kind === "custom" ? "pg_dump archive" : "SQL script"}`,
                warnings: warnings || undefined,
            });
            return;
        }

        if (kind === "json") {
            const parsed = JSON.parse(await fs.promises.readFile(file.path, "utf8"));
            await restoreFromJson(parsed);
            res.json({ message: "Database restored from legacy JSON backup" });
            return;
        }

        res.status(400).json({
            error: "Unrecognised backup file. Expected a pg_dump archive (.dump), an SQL script (.sql), or a legacy .json backup.",
        });
    } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : "Restore failed" });
    } finally {
        await fs.promises.rm(file.path, { force: true }).catch(() => { });
    }
};

/** Row-by-row import of a legacy JSON backup. Throws on failure. */
async function restoreFromJson(backup: {
    version?: number;
    settings?: Record<string, unknown>;
    data?: Record<string, unknown[]>;
}): Promise<void> {
    if (!backup?.data) {
        throw new Error("Invalid backup file — missing data");
    }

    // Restore settings in DB
    if (backup.settings) {
        for (const [key, value] of Object.entries(backup.settings)) {
            const fullKey = `company.${key}`;
            const strValue = typeof value === "object" ? JSON.stringify(value) : String(value);
            const type = typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : typeof value === "object" ? "json" : "string";
            await prisma.setting.upsert({
                where: { key: fullKey },
                create: { key: fullKey, value: strValue, type },
                update: { value: strValue, type }
            });
        }
        await loadSettingsFromDb();
    }

    const d = backup.data;

    // Wipe and restore inside a transaction
    await prisma.$transaction(async (tx) => {
        // Delete in reverse dependency order
        await tx.advanceBookingItems.deleteMany();
        await tx.advanceBooking.deleteMany();
        await tx.promotionItems.deleteMany();
        await tx.promotion.deleteMany();
        await tx.packageItem.deleteMany();
        await tx.package.deleteMany();
        await tx.heldPurchase.deleteMany();
        await tx.heldSale.deleteMany();
        await tx.stockAuditItem.deleteMany();
        await tx.stockAudit.deleteMany();
        await tx.stockMovement.deleteMany();
        await tx.expense.deleteMany();
        await tx.employeeAdvance.deleteMany();
        await tx.salarySlip.deleteMany();
        await tx.employeeLedger.deleteMany();
        await tx.employee.deleteMany();
        await tx.purchasePayment.deleteMany();
        await tx.purchaseItem.deleteMany();
        await tx.purchase.deleteMany();
        await tx.salePayment.deleteMany();
        await tx.saleItem.deleteMany();
        await tx.sale.deleteMany();
        await tx.productVariant.deleteMany();
        await tx.product.deleteMany();
        await tx.brand.deleteMany();
        await tx.category.deleteMany();
        await tx.supplierPayment.deleteMany();
        await tx.supplierLedger.deleteMany();
        await tx.supplier.deleteMany();
        await tx.customerPayment.deleteMany();
        await tx.customerLedger.deleteMany();
        await tx.customer.deleteMany();
        // Both point at accounts, so they go first (transfers were missing,
        // which made any restore with a transfer fail on the foreign key).
        await tx.capitalEntry.deleteMany();
        await tx.accountTransfer.deleteMany();
        await tx.account.deleteMany();
        await tx.user.deleteMany();

        // Re-insert in dependency order
        if (d.users?.length) await tx.user.createMany({ data: d.users as any[], skipDuplicates: true });
        if (d.accounts?.length) await tx.account.createMany({ data: d.accounts as any[], skipDuplicates: true });
        if (d.accountTransfers?.length) await tx.accountTransfer.createMany({ data: d.accountTransfers as any[], skipDuplicates: true });
        if (d.capitalEntries?.length) await tx.capitalEntry.createMany({ data: d.capitalEntries as any[], skipDuplicates: true });
        if (d.customers?.length) await tx.customer.createMany({ data: d.customers as any[], skipDuplicates: true });
        if (d.customerLedger?.length) await tx.customerLedger.createMany({ data: d.customerLedger as any[], skipDuplicates: true });
        if (d.customerPayments?.length) await tx.customerPayment.createMany({ data: d.customerPayments as any[], skipDuplicates: true });
        if (d.suppliers?.length) await tx.supplier.createMany({ data: d.suppliers as any[], skipDuplicates: true });
        if (d.supplierLedger?.length) await tx.supplierLedger.createMany({ data: d.supplierLedger as any[], skipDuplicates: true });
        if (d.supplierPayments?.length) await tx.supplierPayment.createMany({ data: d.supplierPayments as any[], skipDuplicates: true });
        if (d.categories?.length) await tx.category.createMany({ data: d.categories as any[], skipDuplicates: true });
        if (d.brands?.length) await tx.brand.createMany({ data: d.brands as any[], skipDuplicates: true });
        if (d.products?.length) await tx.product.createMany({ data: d.products as any[], skipDuplicates: true });
        if (d.productVariants?.length) await tx.productVariant.createMany({ data: d.productVariants as any[], skipDuplicates: true });
        // Before sales: sales and sale items reference the promotion they used.
        if (d.promotions?.length) await tx.promotion.createMany({ data: d.promotions as any[], skipDuplicates: true });
        if (d.promotionItems?.length) await tx.promotionItems.createMany({ data: d.promotionItems as any[], skipDuplicates: true });
        if (d.sales?.length) await tx.sale.createMany({ data: d.sales as any[], skipDuplicates: true });
        if (d.saleItems?.length) await tx.saleItem.createMany({ data: d.saleItems as any[], skipDuplicates: true });
        if (d.salePayments?.length) await tx.salePayment.createMany({ data: d.salePayments as any[], skipDuplicates: true });
        if (d.purchases?.length) await tx.purchase.createMany({ data: d.purchases as any[], skipDuplicates: true });
        if (d.purchaseItems?.length) await tx.purchaseItem.createMany({ data: d.purchaseItems as any[], skipDuplicates: true });
        if (d.purchasePayments?.length) await tx.purchasePayment.createMany({ data: d.purchasePayments as any[], skipDuplicates: true });
        if (d.employees?.length) await tx.employee.createMany({ data: d.employees as any[], skipDuplicates: true });
        if (d.employeeLedger?.length) await tx.employeeLedger.createMany({ data: d.employeeLedger as any[], skipDuplicates: true });
        if (d.salarySlips?.length) await tx.salarySlip.createMany({ data: d.salarySlips as any[], skipDuplicates: true });
        if (d.employeeAdvances?.length) await tx.employeeAdvance.createMany({ data: d.employeeAdvances as any[], skipDuplicates: true });
        if (d.expenses?.length) await tx.expense.createMany({ data: d.expenses as any[], skipDuplicates: true });
        if (d.stockMovements?.length) await tx.stockMovement.createMany({ data: d.stockMovements as any[], skipDuplicates: true });
        if (d.stockAudits?.length) await tx.stockAudit.createMany({ data: d.stockAudits as any[], skipDuplicates: true });
        if (d.stockAuditItems?.length) await tx.stockAuditItem.createMany({ data: d.stockAuditItems as any[], skipDuplicates: true });
        if (d.heldSales?.length) await tx.heldSale.createMany({ data: d.heldSales as any[], skipDuplicates: true });
        if (d.heldPurchases?.length) await tx.heldPurchase.createMany({ data: d.heldPurchases as any[], skipDuplicates: true });
        if (d.packages?.length) await tx.package.createMany({ data: d.packages as any[], skipDuplicates: true });
        if (d.packageItems?.length) await tx.packageItem.createMany({ data: d.packageItems as any[], skipDuplicates: true });
        if (d.advanceBookings?.length) await tx.advanceBooking.createMany({ data: d.advanceBookings as any[], skipDuplicates: true });
        if (d.advanceBookingItems?.length) await tx.advanceBookingItems.createMany({ data: d.advanceBookingItems as any[], skipDuplicates: true });
    }, { timeout: 120000 });
}
