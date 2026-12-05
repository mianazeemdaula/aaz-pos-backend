import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    aggregateCategorySales,
    categoryLabel,
    descendantIds,
    type CategoryInfo,
    type SaleInput,
} from "../category-sales";

// Drinks(1) › Juice(2) ; Snacks(3)
const cats: CategoryInfo[] = [
    { id: 1, name: "Drinks", parentId: null },
    { id: 2, name: "Juice", parentId: 1 },
    { id: 3, name: "Snacks", parentId: null },
];

const line = (variantId: number, categoryId: number, qty: number, unitNet: number, unitCost: number, name = `P${variantId}`) => ({
    quantity: qty,
    totalPrice: unitNet * qty,
    avgCostPrice: unitCost,
    variant: { id: variantId, name: "Unit", product: { id: variantId * 10, name, categoryId } },
});

describe("category helpers", () => {
    it("builds a parent › child label", () => {
        const m = new Map(cats.map(c => [c.id, c]));
        assert.equal(categoryLabel(2, m), "Drinks › Juice");
        assert.equal(categoryLabel(3, m), "Snacks");
        assert.equal(categoryLabel(99, m), "Category #99");
    });

    it("descendantIds includes the root and all sub-categories", () => {
        assert.deepEqual([...descendantIds(1, cats)].sort(), [1, 2]);
        assert.deepEqual([...descendantIds(3, cats)], [3]);
    });

    it("survives a parent cycle", () => {
        const cyc: CategoryInfo[] = [{ id: 1, name: "A", parentId: 2 }, { id: 2, name: "B", parentId: 1 }];
        assert.equal(categoryLabel(1, new Map(cyc.map(c => [c.id, c]))), "B › A");
        assert.deepEqual([...descendantIds(1, cyc)].sort(), [1, 2]);
    });
});

describe("aggregateCategorySales", () => {
    // Sale 1: juice 2×100 (cost 60) + snacks 1×200 (cost 150), invoice discount 40
    //   subtotal 400 → juice carries 40×200/400 = 20, snacks 20
    // Sale 2: juice 1×100 (cost 60), no discount
    // Sale 3 (return): juice −1×100 (cost 60)
    const sales: SaleInput[] = [
        { id: 1, discount: 40, items: [line(1, 2, 2, 100, 60, "Mango Juice"), line(2, 3, 1, 200, 150, "Chips")] },
        { id: 2, discount: 0, items: [line(1, 2, 1, 100, 60, "Mango Juice")] },
        { id: 3, discount: 0, items: [line(1, 2, -1, 100, 60, "Mango Juice")] },
    ];

    it("splits sales, returns, discount, cost and profit per category", () => {
        const r = aggregateCategorySales(sales, cats);
        const juice = r.categories.find(c => c.categoryId === 2)!;
        assert.equal(juice.label, "Drinks › Juice");
        assert.equal(juice.qtySold, 3);
        assert.equal(juice.qtyReturned, 1);
        assert.equal(juice.grossSales, 300);
        assert.equal(juice.returns, 100);
        assert.equal(juice.invoiceDiscount, 20);
        assert.equal(juice.netSales, 180);          // 300 − 100 − 20
        assert.equal(juice.cost, 120);              // 60×(2+1−1)
        assert.equal(juice.profit, 60);
        assert.equal(juice.margin, 33.33);
        assert.equal(juice.invoices, 3);

        const snacks = r.categories.find(c => c.categoryId === 3)!;
        assert.equal(snacks.netSales, 180);         // 200 − 20
        assert.equal(snacks.cost, 150);
        assert.equal(snacks.profit, 30);
    });

    it("totals reconcile with the invoices (net of tax)", () => {
        const r = aggregateCategorySales(sales, cats);
        // invoices: (400−40) + 100 + (−100) = 360
        assert.equal(r.totals.netSales, 360);
        assert.equal(r.totals.cost, 270);
        assert.equal(r.totals.profit, 90);
        assert.equal(r.totals.invoices, 3);
        const sumNet = r.categories.reduce((s, c) => s + c.netSales, 0);
        assert.equal(sumNet, r.totals.netSales);
        const sumShare = r.categories.reduce((s, c) => s + c.share, 0);
        assert.equal(sumShare, 100);
    });

    it("filter keeps only the chosen categories but the discount share is unchanged", () => {
        const r = aggregateCategorySales(sales, cats, descendantIds(1, cats));
        assert.deepEqual(r.categories.map(c => c.categoryId), [2]);
        assert.equal(r.categories[0].invoiceDiscount, 20); // still 20, not the whole 40
        assert.equal(r.totals.netSales, 180);
        assert.equal(r.categories[0].share, 100);
        assert.deepEqual(r.items.map(i => i.name), ["Mango Juice"]);
    });

    it("lists items grouped in category order, best seller first", () => {
        const r = aggregateCategorySales(sales, cats);
        assert.deepEqual(r.items.map(i => [i.categoryLabel, i.name]), [
            ["Drinks › Juice", "Mango Juice"],
            ["Snacks", "Chips"],
        ]);
        const juice = r.items[0];
        assert.equal(juice.qtySold, 3);
        assert.equal(juice.qtyReturned, 1);
        assert.equal(juice.netSales, 180);
    });

    it("shows the variant name when it's not the default unit", () => {
        const s: SaleInput[] = [{
            id: 9, discount: 0,
            items: [{ quantity: 1, totalPrice: 1200, avgCostPrice: 900,
                variant: { id: 7, name: "Dozen", product: { id: 70, name: "Eggs", categoryId: 3 } } }],
        }];
        assert.equal(aggregateCategorySales(s, cats).items[0].name, "Eggs (Dozen)");
    });

    it("handles an empty period and a zero-value sale without dividing by zero", () => {
        const empty = aggregateCategorySales([], cats);
        assert.equal(empty.totals.netSales, 0);
        assert.equal(empty.totals.margin, 0);
        assert.deepEqual(empty.categories, []);

        const free = aggregateCategorySales([{ id: 5, discount: 10, items: [line(1, 2, 1, 0, 50)] }], cats);
        assert.equal(free.categories[0].invoiceDiscount, 0);
        assert.equal(free.categories[0].profit, -50);
        assert.equal(free.categories[0].margin, 0);
    });

    it("rounds money to 2 decimals", () => {
        const s: SaleInput[] = [{ id: 1, discount: 10, items: [line(1, 2, 1, 100, 0), line(2, 3, 2, 100, 0)] }];
        const r = aggregateCategorySales(s, cats);
        assert.equal(r.categories.find(c => c.categoryId === 2)!.invoiceDiscount, 3.33);
        assert.equal(r.categories.find(c => c.categoryId === 3)!.invoiceDiscount, 6.67);
    });
});
