import { Router } from "express";
import { listAccounts, getAccount, createAccount, updateAccount, deleteAccount, transferBetweenAccounts, listTransfers, getNextAccountCode, listCapital, createCapital, deleteCapital } from "../controllers/accounts.controller";

const router = Router();

router.get("/", listAccounts);
router.get("/transfers", listTransfers);
router.get("/capital", listCapital);
router.get("/next-code", getNextAccountCode);
router.get("/:id", getAccount);
router.post("/", createAccount);
router.post("/transfer", transferBetweenAccounts);
router.post("/capital", createCapital);
router.delete("/capital/:capitalId", deleteCapital);
router.put("/:id", updateAccount);
router.delete("/:id", deleteAccount);

export default router;
