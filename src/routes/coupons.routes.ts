import { Router } from "express";
import {
    listCoupons, getCoupon, createCoupon, updateCoupon, deleteCoupon, availableCoupons,
} from "../controllers/coupons.controller";

const router = Router();

// A GET so the till can call it with read access, like the promotions list.
router.get("/available", availableCoupons);
router.get("/", listCoupons);
router.get("/:id", getCoupon);
router.post("/", createCoupon);
router.put("/:id", updateCoupon);
router.delete("/:id", deleteCoupon);

export default router;
