/**
 * Helpers for `npm run migration:new`.
 *
 * Prisma writes migration SQL that only works on a database that has never
 * seen it ("CREATE TABLE", "ADD COLUMN"...). Every migration in this project
 * must be safe to run again — some installs were created with `db push` and
 * already have part of a later schema — so the generated SQL is rewritten to
 * the same idempotent forms the hand-written migrations use.
 */

export interface IdempotentResult {
    sql: string;
    /** Statements that can lose data or fail on existing rows — a human must review them. */
    warnings: string[];
}

/** Split Prisma's output into statements. Prisma ends each with ";" at end of line and uses no functions. */
function splitStatements(sql: string): string[] {
    const out: string[] = [];
    let current: string[] = [];
    for (const line of sql.replace(/\r\n/g, "\n").split("\n")) {
        current.push(line);
        if (/;\s*$/.test(line) && !/^\s*--/.test(line)) {
            out.push(current.join("\n"));
            current = [];
        }
    }
    const rest = current.join("\n");
    if (rest.trim()) out.push(rest);
    return out;
}

const wrapDuplicate = (stmt: string) =>
    `DO $$ BEGIN\n    ${stmt.trim().replace(/\n/g, "\n    ")}\nEXCEPTION\n    WHEN duplicate_object THEN NULL;\nEND $$;`;

const RISKY: [RegExp, string][] = [
    [/\bDROP\s+TABLE\b/i, "drops a table (all its rows are lost)"],
    [/\bDROP\s+COLUMN\b/i, "drops a column (its data is lost)"],
    [/\bALTER\s+COLUMN\b[^;]*\bTYPE\b/i, "changes a column type (may fail or truncate existing data)"],
    [/\bSET\s+NOT\s+NULL\b/i, "makes a column required (fails if existing rows have no value)"],
    [/\bRENAME\b/i, "renames something (check it was not generated as drop + add)"],
    [/\bDROP\s+TYPE\b/i, "drops an enum type"],
];

/** Rewrite Prisma-generated PostgreSQL so it can run more than once. */
export function makeIdempotent(sql: string): IdempotentResult {
    const warnings: string[] = [];
    const out: string[] = [];

    for (const raw of splitStatements(sql)) {
        // Keep comment-only chunks (Prisma's "-- CreateTable" headers, warnings) as they are.
        const code = raw.split("\n").filter((l) => !/^\s*--/.test(l)).join("\n").trim();
        if (!code) {
            out.push(raw);
            continue;
        }
        const lead = raw.slice(0, raw.indexOf(code.split("\n")[0]));
        let stmt = code;

        for (const [re, why] of RISKY) {
            if (re.test(stmt)) warnings.push(`${why}: ${stmt.split("\n")[0].slice(0, 120)}`);
        }

        if (/^CREATE\s+TYPE\b/i.test(stmt)) {
            stmt = wrapDuplicate(stmt);
        } else if (/^ALTER\s+TABLE\b[^;]*\bADD\s+CONSTRAINT\b/i.test(stmt) && !/\bADD\s+COLUMN\b/i.test(stmt)) {
            stmt = wrapDuplicate(stmt);
        } else {
            stmt = stmt
                .replace(/^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, "CREATE TABLE IF NOT EXISTS ")
                .replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/i, (_m, u) => `CREATE ${u ?? ""}INDEX IF NOT EXISTS `)
                .replace(/^DROP\s+(TABLE|INDEX|TYPE)\s+(?!IF\s+EXISTS)/i, (_m, k) => `DROP ${k} IF EXISTS `)
                .replace(/\bADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS)/gi, "ADD COLUMN IF NOT EXISTS ")
                .replace(/\bDROP\s+COLUMN\s+(?!IF\s+EXISTS)/gi, "DROP COLUMN IF EXISTS ")
                .replace(/\bDROP\s+CONSTRAINT\s+(?!IF\s+EXISTS)/gi, "DROP CONSTRAINT IF EXISTS ")
                .replace(/\bADD\s+VALUE\s+(?!IF\s+NOT\s+EXISTS)/gi, "ADD VALUE IF NOT EXISTS ");
        }
        out.push(lead + stmt);
    }

    return { sql: out.join("\n").trim() + "\n", warnings };
}

/**
 * Database objects the migrations add on purpose that schema.prisma does not
 * model, so a diff "from migrations to schema" always asks to drop them:
 *   *_trgm_idx — pg_trgm GIN indexes for fast name / phone / barcode search
 *                (20260814000000_performance_indexes).
 * Add a pattern here only for something deliberately kept outside the schema.
 */
export const INTENTIONAL_EXTRA_INDEXES: RegExp[] = [/_trgm_idx$/];

/** Remove "DROP INDEX" statements (and their comment headers) for intentional extras. */
export function withoutIntentionalExtras(sql: string, patterns = INTENTIONAL_EXTRA_INDEXES): string {
    const kept: string[] = [];
    for (const chunk of sql.replace(/\r\n/g, "\n").split(/\n(?=--\s)/)) {
        const m = chunk.match(/DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?"([^"]+)"\s*;/i);
        const onlyThat = m && chunk.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--")).length === 1;
        if (onlyThat && patterns.some((p) => p.test(m![1]))) continue;
        kept.push(chunk);
    }
    return kept.join("\n");
}

/** True when Prisma's diff has nothing to apply. */
export function isEmptyDiff(sql: string): boolean {
    return sql
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("--"))
        .length === 0;
}

/** "Add Capital Entries!" → "add_capital_entries" */
export function slugifyMigrationName(name: string): string {
    return name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 60);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/**
 * Folder name "YYYYMMDDHHmmss_slug". Always sorts after every existing
 * migration, so the runner (which applies in name order) never skips it.
 */
export function nextMigrationFolder(slug: string, existing: string[], now = new Date()): string {
    let stamp =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const last = [...existing].sort().pop()?.slice(0, 14);
    if (last && /^\d{14}$/.test(last) && stamp <= last) {
        stamp = (BigInt(last) + 1n).toString().padStart(14, "0");
    }
    return `${stamp}_${slug}`;
}
