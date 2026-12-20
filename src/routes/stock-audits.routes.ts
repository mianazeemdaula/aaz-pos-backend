import { Router } from "express";
import {
    listStockAudits, getStockAudit, createStockAudit, saveStockAuditCounts, completeStockAudit, cancelStockAudit,
} from "../controllers/stock-audits.controller";

const router = Router();

router.get("/", listStockAudits);
router.get("/:id", getStockAudit);
router.post("/", createStockAudit);
router.patch("/:id/items", saveStockAuditCounts);
router.post("/:id/complete", completeStockAudit);
router.post("/:id/cancel", cancelStockAudit);

export default router;
