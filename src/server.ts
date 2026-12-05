import app from "./app";
import { seedDatabase } from "./prisma/seed";
import { migrateDatabase } from "./prisma/migrate";
import { prisma } from "./prisma/prisma";
import { checkDatabaseSchema, logSchemaCheck } from "./prisma/schema-check";
import { formatReport } from "./prisma/schema-manifest";
import { checkForUpdates } from "./utils/auto-updater";
import { initializeCompanySettings } from "./controllers/settings.controller";
import { warmUpPdfWorkers, shutdownPdfWorkers } from "./utils/pdf";
// https://o.fbr.gov.pk/newcu/tariff/ByDescriptionSearch.asp
const PORT = process.env.PORT || 4001;

async function checkDatabaseConnection(): Promise<void> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    console.log("✔ Database connection established.");
  } catch (error) {
    console.error("✖ Database connection failed:", error);
    process.exit(1);
  }
}

async function bootstrap() {
  const shouldMigrate = process.argv.includes("--migrate");
  const shouldSeed = process.argv.includes("--seed");
  const shouldCheckSchema = process.argv.includes("--check-schema");

  // posserver.exe --check-schema : report and exit (0 = matches, 2 = out of date, 1 = could not check)
  if (shouldCheckSchema && !shouldMigrate && !shouldSeed) {
    try {
      const report = await checkDatabaseSchema();
      if (!report) {
        process.exitCode = 1;
      } else {
        console.log(formatReport(report, { verbose: true }));
        process.exitCode = report.ok && report.pendingMigrations.length === 0 ? 0 : 2;
      }
    } catch (error) {
      console.error("Schema check failed:", error);
      process.exitCode = 1;
    } finally {
      await prisma.$disconnect();
    }
    return;
  }

  if (shouldMigrate || shouldSeed) {
    try {
      if (shouldMigrate) {
        await migrateDatabase();
        // Confirm the result matches what this version expects.
        const report = await checkDatabaseSchema();
        if (report) {
          console.log(formatReport(report));
          if (!report.ok) process.exitCode = 2;
        }
      }

      if (shouldSeed) {
        await seedDatabase();
        console.log("Seeding completed");
      }
    } catch (error) {
      console.error("Database setup failed:", error);
      process.exitCode = 1;
    } finally {
      await prisma.$disconnect();
    }
    return;
  }

  // Check for a new .exe release before starting the HTTP server.
  // This call exits the process (and hands off to the updater bat) only when
  // a new version was found and downloaded successfully.
  await checkForUpdates();

  await checkDatabaseConnection();

  // Warn (never block) when the database is behind this version.
  await logSchemaCheck();

  // Initialize and cache company settings
  await initializeCompanySettings();

  // Spin up a report-rendering thread now so the first PDF of the day does
  // not pay the module-load and font-parse cost. The pool retires idle
  // threads on its own.
  warmUpPdfWorkers();

  const server = app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Server running on http://localhost:${PORT}`);
  });

  const shutdown = () => {
    server.close();
    void shutdownPdfWorkers();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void bootstrap();
