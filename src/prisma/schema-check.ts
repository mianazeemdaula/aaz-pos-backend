import { prisma } from "./prisma";
import { compareSchema, formatReport, loadManifest, manifestPath, readLiveSchema, type SchemaReport } from "./schema-manifest";

/** The last check's result, for /api/health. null until a check has run (or when no manifest is shipped). */
let lastReport: (SchemaReport & { checkedAt: string }) | null = null;
export const getLastSchemaReport = () => lastReport;

/**
 * Compare the connected database with the shipped schema manifest.
 * Returns null when no manifest is available (older build, or dev without
 * `npm run migration:check`) — the check is skipped, never fatal.
 */
export async function checkDatabaseSchema(): Promise<SchemaReport | null> {
    const manifest = loadManifest();
    if (!manifest) {
        console.warn(`Schema check skipped: no manifest at ${manifestPath()} (run npm run migration:check before building).`);
        return null;
    }

    const live = await readLiveSchema((sql) => prisma.$queryRawUnsafe<Record<string, unknown>[]>(sql));
    let applied: string[] = [];
    try {
        const rows = await prisma.$queryRawUnsafe<{ name: string }[]>("SELECT name FROM app_migrations");
        applied = rows.map((r) => r.name);
    } catch {
        // No ledger yet: every shipped migration counts as pending.
    }

    const report = compareSchema(manifest, live, { shipped: manifest.migrations, applied });
    lastReport = { ...report, checkedAt: new Date().toISOString() };
    return report;
}

/** Run the check at startup and log the outcome. Never throws — a shop must still open. */
export async function logSchemaCheck(): Promise<void> {
    try {
        const report = await checkDatabaseSchema();
        if (!report) return;
        const text = formatReport(report);
        if (report.ok && report.pendingMigrations.length === 0) console.log(text);
        else console.warn(`\n${text}\n`);
    } catch (err) {
        console.warn("Schema check could not run:", err instanceof Error ? err.message : err);
    }
}
