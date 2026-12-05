import { test } from "node:test";
import assert from "node:assert/strict";
import { parLevel, parseRange, purchaseVariant, toMinor, trustedCost, validateDraftInput } from "../agent-math";

test("toMinor converts rupee floats to exact paisa", () => {
    assert.equal(toMinor(85450), 8545000);
    assert.equal(toMinor(0.1 + 0.2), 30);
    assert.equal(toMinor(19.995), 2000);
    assert.equal(toMinor(null), 0);
    assert.equal(toMinor(Number.NaN), 0);
});

test("trustedCost falls back to 95% of price when avg cost is corrupt", () => {
    assert.equal(trustedCost(120, 200), 120);
    assert.equal(trustedCost(-5, 200), 190);
    assert.equal(trustedCost(2e9, 200), 190);
});

test("parLevel covers recent sales velocity, at least twice the reorder level", () => {
    assert.equal(parLevel(10, 0, 60, 14), 20);
    assert.equal(parLevel(10, 600, 60, 14), 140); // 10/day × 14 days
    assert.equal(parLevel(0, 0, 60, 14), 1);
});

test("purchaseVariant prefers the base unit", () => {
    const vs = [
        { id: 1, factor: 12, isDefault: true },
        { id: 2, factor: 1, isDefault: false },
    ];
    assert.equal(purchaseVariant(vs)?.id, 2);
    assert.equal(purchaseVariant([{ id: 3, factor: 6, isDefault: false }])?.id, 3);
    assert.equal(purchaseVariant([]), undefined);
});

test("parseRange builds a local [start, end) range", () => {
    const r = parseRange("2026-11-27", "2026-11-27")!;
    assert.equal(r.end.getTime() - r.start.getTime(), 86_400_000);
    assert.equal(r.start.getHours(), 0);
    assert.equal(parseRange("2026-11-28", "2026-11-27"), null);
    assert.equal(parseRange("27-11-2026", "2026-11-27"), null);
});

test("validateDraftInput rejects bad purchase-order bodies", () => {
    assert.deepEqual(validateDraftInput({ supplierId: "3", lines: [{ productId: "7", quantity: 12 }] }), {
        supplierId: 3,
        lines: [{ productId: 7, quantity: 12 }],
    });
    assert.equal(typeof validateDraftInput({ supplierId: 3, lines: [] }), "string");
    assert.equal(typeof validateDraftInput({ supplierId: 3, lines: [{ productId: 7, quantity: 0 }] }), "string");
    assert.equal(typeof validateDraftInput({ supplierId: 3, lines: [{ productId: 7, quantity: 1.5 }] }), "string");
    assert.equal(
        typeof validateDraftInput({ supplierId: 3, lines: [{ productId: 7, quantity: 1 }, { productId: 7, quantity: 2 }] }),
        "string",
    );
});
