import fs from "fs";
import path from "path";

/**
 * SCHEMA CHECK — does this database have the tables, columns and enum values
 * the running code expects?
 *
 * `npm run migration:check` builds a database from the migrations, confirms
 * it matches schema.prisma, and records its shape in expected-schema.json.
 * The exe ships that file and compares it with the client's database at
 * startup (and on `--check-schema`), so a missed `--migrate` is reported in
 * plain words instead of surfacing later as a 500 on one screen.
 * No Prisma CLI is needed on the client.
 */

export interface ColumnShape {
    /** Postgres udt_name: int4, text, float8, timestamp, bool, jsonb, or an enum's name. */
    type: string;
    nullable: boolean;
}

export interface SchemaShape {
    tables: Record<string, Record<string, ColumnShape>>;
    enums: Record<string, string[]>;
}

export interface SchemaManifest extends SchemaShape {
    generatedAt: string;
    /** Migration folders the shape was built from, in order. */
    migrations: string[];
}

export interface SchemaReport {
    ok: boolean;
    /** Things the code needs that the database lacks — features will fail. */
    problems: string[];
    /** Harmless differences (extra tables/columns, e.g. from older installs). */
    notes: string[];
    /** Shipped migrations this database has not recorded as applied. */
    pendingMigrations: string[];
}

/** Bookkeeping tables that are not part of the Prisma schema. */
const IGNORED_TABLES = new Set(["app_migrations", "_prisma_migrations"]);

export const COLUMNS_SQL = `
    SELECT c.table_name, c.column_name, c.udt_name, c.is_nullable
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
    ORDER BY c.table_name, c.ordinal_position`;

export const ENUMS_SQL = `
    SELECT t.typname, e.enumlabel
    FROM pg_type t
    JOIN pg_enum e ON e.enumtypid = t.oid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
    ORDER BY t.typname, e.enumsortorder`;

type Row = Record<string, unknown>;

/** Read a database's shape. `query` runs SQL and returns rows (Prisma or pg). */
export async function readLiveSchema(query: (sql: string) => Promise<Row[]>): Promise<SchemaShape> {
    const [columns, enums] = await Promise.all([query(COLUMNS_SQL), query(ENUMS_SQL)]);
    const shape: SchemaShape = { tables: {}, enums: {} };
    for (const r of columns) {
        const table = String(r.table_name);
        if (IGNORED_TABLES.has(table)) continue;
        (shape.tables[table] ??= {})[String(r.column_name)] = {
            type: String(r.udt_name),
            nullable: String(r.is_nullable).toUpperCase() === "YES",
        };
    }
    for (const r of enums) (shape.enums[String(r.typname)] ??= []).push(String(r.enumlabel));
    return shape;
}

/** Compare the expected shape with a live database. Pure — unit tested. */
export function compareSchema(
    expected: SchemaShape,
    actual: SchemaShape,
    migrations: { shipped: string[]; applied: string[] } = { shipped: [], applied: [] },
): SchemaReport {
    const problems: string[] = [];
    const notes: string[] = [];

    for (const [table, columns] of Object.entries(expected.tables)) {
        const live = actual.tables[table];
        if (!live) {
            problems.push(`Missing table "${table}"`);
            continue;
        }
        for (const [column, want] of Object.entries(columns)) {
            const got = live[column];
            if (!got) problems.push(`Missing column "${table}"."${column}"`);
            else if (got.type !== want.type) problems.push(`Column "${table}"."${column}" is ${got.type}, expected ${want.type}`);
            else if (got.nullable && !want.nullable) notes.push(`Column "${table}"."${column}" allows empty values; the schema requires a value`);
        }
        for (const column of Object.keys(live)) {
            if (!columns[column]) notes.push(`Extra column "${table}"."${column}" (not used by this version)`);
        }
    }
    for (const table of Object.keys(actual.tables)) {
        if (!expected.tables[table]) notes.push(`Extra table "${table}" (not used by this version)`);
    }
    for (const [name, values] of Object.entries(expected.enums)) {
        const live = actual.enums[name];
        if (!live) {
            problems.push(`Missing enum type "${name}"`);
            continue;
        }
        const missing = values.filter((v) => !live.includes(v));
        if (missing.length) problems.push(`Enum "${name}" is missing ${missing.map((v) => `'${v}'`).join(", ")}`);
    }

    const applied = new Set(migrations.applied);
    const pendingMigrations = migrations.shipped.filter((m) => !applied.has(m));

    return { ok: problems.length === 0, problems, notes, pendingMigrations };
}

/** Where the manifest lives: next to the exe in production, in src/prisma in development. */
export function manifestPath(): string {
    const isPkg = typeof (process as any).pkg !== "undefined";
    return isPkg
        ? path.join(path.dirname(process.execPath), "prisma", "expected-schema.json")
        : path.join(__dirname, "..", "..", "src", "prisma", "expected-schema.json");
}

export function loadManifest(file = manifestPath()): SchemaManifest | null {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as SchemaManifest;
}

/** Plain-text report for the console. */
export function formatReport(report: SchemaReport, opts: { verbose?: boolean } = {}): string {
    const lines: string[] = [];
    if (report.ok && report.pendingMigrations.length === 0) {
        lines.push("✔ Database schema matches this version.");
    } else {
        if (!report.ok) {
            lines.push(`✖ Database schema is out of date — ${report.problems.length} problem(s):`);
            for (const p of report.problems.slice(0, 25)) lines.push(`    - ${p}`);
            if (report.problems.length > 25) lines.push(`    … and ${report.problems.length - 25} more`);
        }
        if (report.pendingMigrations.length) {
            lines.push(`${report.ok ? "!" : " "} ${report.pendingMigrations.length} migration(s) not applied: ${report.pendingMigrations.join(", ")}`);
        }
        lines.push("  Fix: close the app and run  posserver.exe --migrate  (take a backup first).");
    }
    if (opts.verbose && report.notes.length) {
        lines.push(`  Notes (${report.notes.length}, harmless):`);
        for (const n of report.notes.slice(0, 25)) lines.push(`    · ${n}`);
    }
    return lines.join("\n");
}
