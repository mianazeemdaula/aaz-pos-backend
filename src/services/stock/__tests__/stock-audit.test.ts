import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { auditPostings, auditReference, auditSummary, parseCount } from "../stock-audit";

const line = (productId: number, systemQty: number, countedQty: number | null, unitCost = 10) =>
    ({ productId, systemQty, countedQty, unitCost });

describe("auditPostings", () => {
    it("posts counted − snapshot, valued at the snapshot cost", () => {
        assert.deepEqual(auditPostings([line(1, 10, 7), line(2, 5, 8, 2)]), [
            { productId: 1, variance: -3, value: -30 },
            { productId: 2, variance: 3, value: 6 },
        ]);
    });

    it("skips uncounted and matching lines", () => {
        assert.deepEqual(auditPostings([line(1, 10, null), line(2, 4, 4)]), []);
    });

    it("treats a count of zero as a real count", () => {
        assert.deepEqual(auditPostings([line(1, 6, 0)]), [{ productId: 1, variance: -6, value: -60 }]);
    });
});

describe("auditSummary", () => {
    it("totals counted lines and net variance", () => {
        assert.deepEqual(auditSummary([line(1, 10, 7), line(2, 5, 8), line(3, 1, null), line(4, 2, 2)]), {
            totalItems: 4, countedItems: 3, varianceItems: 2, netVarianceQty: 0, netVarianceValue: 0,
        });
    });
});

describe("parseCount", () => {
    it("accepts whole numbers ≥ 0 and null, rejects the rest", () => {
        assert.equal(parseCount(0), 0);
        assert.equal(parseCount(null), null);
        assert.equal(parseCount(-1), undefined);
        assert.equal(parseCount(1.5), undefined);
        assert.equal(parseCount("3"), undefined);
    });
});

it("formats references", () => assert.equal(auditReference(7), "AUD-0007"));
