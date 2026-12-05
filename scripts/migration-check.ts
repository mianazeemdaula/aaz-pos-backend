/**
 * npm run migration:check
 *
 * Proves the migrations folder builds exactly the database schema.prisma
 * describes, using a throwaway database on the local PostgreSQL server:
 *   1. create  pos_migcheck_<time>
 *   2. apply every migration with the app's own runner (same as --migrate)
 *   3. ask Prisma for the diff between that database and schema.prisma
 *   4. in sync → write src/prisma/expected-schema.json (shipped with the exe
 *      for the client-side schema check) and schema.snapshot.prisma
 *      (the starting point for the next `migration:new`)
 *   5. drop the throwaway database
 *
 * Exits 1 when they differ, so it can guard `build:exe`.
 * Uses DATABASE_URL from .env only for the server address and credentials;
 * the configured database itself is never touched.
 */
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { isEmptyDiff, withoutIntentionalExtras } from "../src/prisma/migration-sql";
import { readLiveSchema, type SchemaManifest } from "../src/prisma/schema-manifest";

const ROOT = path.join(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Client } = require("pg");

const SCHEMA = "src/prisma/schema.prisma";
const SNAPSHOT = path.join(ROOT, "src", "prisma", "schema.snapshot.prisma");
const MANIFEST = path.join(ROOT, "src", "prisma", "expected-schema.json");
const PRISMA_CLI = require.resolve("prisma/build/index.js", { paths: [ROOT] });

function withDatabase(url: string, db: string): string {
    const u = new URL(url);
    u.pathname = `/${db}`;
    return u.toString();
}

async function main(): Promise<number> {
    const baseUrl = process.env.DATABASE_URL;
    if (!baseUrl) {
        console.error("✖ DATABASE_URL is not set in .env");
        return 1;
    }

    const tempDb = `pos_migcheck_${Date.now()}`;
    const tempUrl = withDatabase(baseUrl, tempDb);
    const admin = new Client({ connectionString: withDatabase(baseUrl, "postgres") });
    await admin.connect();
    console.log(`→ Creating throwaway database ${tempDb}`);
    await admin.query(`CREATE DATABASE "${tempDb}"`);

    let prismaToClose: { $disconnect(): Promise<void> } | null = null;
    try {
        // The app's Prisma client reads DATABASE_URL when first imported, so
        // point it at the throwaway database before loading the runner.
        process.env.DATABASE_URL = tempUrl;
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { migrateDatabase } = require("../src/prisma/migrate");
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        prismaToClose = require("../src/prisma/prisma").prisma;
        console.log("→ Applying migrations with the app's runner");
        await migrateDatabase();

        const temp = new Client({ connectionString: tempUrl });
        await temp.connect();
        let migrations: string[];
        let shape;
        try {
            migrations = (await temp.query("SELECT name FROM app_migrations ORDER BY name")).rows.map((r: any) => r.name);
            // The ledger is the runner's own bookkeeping, not part of schema.prisma.
            await temp.query("DROP TABLE app_migrations");
            shape = await readLiveSchema(async (sql) => (await temp.query(sql)).rows);
        } finally {
            await temp.end();
        }

        console.log("→ Comparing the migrated database with schema.prisma");
        let diff: string;
        try {
            diff = execFileSync(
                process.execPath,
                [PRISMA_CLI, "migrate", "diff", "--from-config-datasource", "--to-schema", SCHEMA, "--script"],
                { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DATABASE_URL: tempUrl } },
            );
        } catch (err: any) {
            console.error(`✖ prisma migrate diff failed:\n${err.stderr || err.message}`);
            return 1;
        }

        // Search indexes the migrations add on purpose are not drift.
        diff = withoutIntentionalExtras(diff);
        if (!isEmptyDiff(diff)) {
            console.error("\n✖ The migrations do not build the database schema.prisma describes.");
            console.error("  SQL that would close the gap (from migrations → schema.prisma):\n");
            console.error(diff.split("\n").map((l) => `    ${l}`).join("\n"));
            console.error("\n  If you changed schema.prisma: npm run migration:new <name>");
            console.error("  If a migration added something on purpose that the schema lacks: add it to schema.prisma.\n");
            return 1;
        }

        const manifest: SchemaManifest = { generatedAt: new Date().toISOString(), migrations, ...shape };
        fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
        fs.copyFileSync(path.join(ROOT, SCHEMA), SNAPSHOT);

        const tables = Object.keys(shape.tables).length;
        console.log(`\n✔ ${migrations.length} migrations build exactly schema.prisma (${tables} tables, ${Object.keys(shape.enums).length} enums).`);
        console.log("  Updated src/prisma/expected-schema.json and src/prisma/schema.snapshot.prisma\n");
        return 0;
    } finally {
        if (prismaToClose) await prismaToClose.$disconnect().catch(() => {});
        await admin.query(`DROP DATABASE IF EXISTS "${tempDb}" WITH (FORCE)`).catch((e: Error) =>
            console.warn(`! Could not drop ${tempDb}: ${e.message}`),
        );
        await admin.end();
    }
}

main()
    .then((code) => process.exit(code))
    .catch((err) => {
        console.error("✖ migration:check failed:", err);
        process.exit(1);
    });
