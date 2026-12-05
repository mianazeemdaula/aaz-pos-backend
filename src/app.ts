import express from "express";
import cors from "cors";
import path from "path";
import apiRouter from "./routes";
import agentRouter from "./agent/agent.routes";
import { isThreadedRenderingEnabled, getPoolSize } from "./utils/pdf";
import { getLastSchemaReport } from "./prisma/schema-check";

const app = express();
app.use(cors());
app.use(express.json());

// Serve uploaded files
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

// Serve public folder for updates and general static files
app.use("/public", express.static(path.join(process.cwd(), "public")));

app.get("/", (_req, res) => res.json({ message: "POS API" }));
app.get("/api/health", (_req, res) =>
    res.json({
        status: "OK",
        pdf: { threaded: isThreadedRenderingEnabled(), workers: getPoolSize() },
        // Startup schema check against the shipped manifest (null = not run / no manifest).
        schema: (() => {
            const r = getLastSchemaReport();
            return r ? { ok: r.ok, problems: r.problems.length, pendingMigrations: r.pendingMigrations, checkedAt: r.checkedAt } : null;
        })(),
    })
);
// AI agent integration: own token auth (AGENT_API_TOKEN), off when unset.
app.use("/api/agent", agentRouter);
app.use("/api", apiRouter);

export default app;
