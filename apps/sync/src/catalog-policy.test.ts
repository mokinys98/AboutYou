import { describe, expect, it } from "vitest";
import type { CollectionResult } from "@catalog/aboutyou-provider";
import { catalogCollectionDecision, catalogCollectionIssue } from "./catalog-policy";

const result = (
  count: number, total: number | null, complete = true,
  terminationReason: CollectionResult["terminationReason"] = complete ? "target-reached" : "stalled"
): CollectionResult => ({
  products: Array.from({ length: count }, () => ({} as CollectionResult["products"][number])),
  pages: 1, expectedTotal: total, complete, mode: "direct-stream", terminationReason
});

describe("catalog coverage before disappearance reconciliation", () => {
  it("accepts full coverage and permits reconciliation", () => {
    expect(catalogCollectionDecision(result(50, 50), 100)).toMatchObject({
      accepted: true, reconciliationEligible: true, quality: "exact", issue: null
    });
  });

  it("accepts 99 percent only after natural direct-stream exhaustion", () => {
    expect(catalogCollectionDecision(result(99, 100, false, "stream-exhausted"), 100)).toMatchObject({
      accepted: true, reconciliationEligible: false, quality: "coverage_accepted", completionTotal: 100
    });
    expect(catalogCollectionIssue(result(989, 1000, false, "stream-exhausted"), 1000)).not.toBeNull();
    expect(catalogCollectionIssue(result(99, 100, false, "timeout"), 100)).not.toBeNull();
    expect(catalogCollectionIssue({ ...result(99, 100, false, "stream-exhausted"), mode: "scroll-fallback" }, 100)).not.toBeNull();
  });

  it("accepts a smaller stable visible total when raw coverage is below 99 percent", () => {
    const sample = {
      ...result(932, 958, false, "stream-exhausted"),
      visibleTotal: 936,
      normalizationRejected: 0,
      sourceCountMismatch: true,
      error: "Product stream exhausted below expected total: 932/958"
    };
    expect(catalogCollectionDecision(sample, 1_000)).toMatchObject({
      accepted: true,
      reconciliationEligible: false,
      quality: "visible_total_accepted",
      completionTotal: 936,
      issue: null
    });
  });

  it("does not use a visible total when collection safety gates fail", () => {
    const sample = { ...result(932, 958, false, "stream-exhausted"), visibleTotal: 936, normalizationRejected: 0 };
    const unsafe = [
      { ...sample, terminationReason: "timeout" as const },
      { ...sample, terminationReason: "stalled" as const },
      { ...sample, rateLimited: true },
      { ...sample, mode: "scroll-fallback" as const },
      { ...sample, normalizationRejected: 1 },
      { ...sample, normalizationRejected: undefined },
      { ...sample, sourceCountMismatch: false, error: "collection failed" },
      { ...sample, expectedTotal: 15_001 }
    ];
    for (const candidate of unsafe) {
      expect(catalogCollectionDecision(candidate, 15_000).accepted).toBe(false);
    }
  });

  it("requires a smaller positive safe integer visible total and 99 percent visible coverage", () => {
    const sample = { ...result(932, 958, false, "stream-exhausted"), normalizationRejected: 0 };
    for (const visibleTotal of [0, -1, 957.5, Number.MAX_SAFE_INTEGER + 1, 958, 959]) {
      expect(catalogCollectionDecision({ ...sample, visibleTotal }, 1_000).accepted).toBe(false);
    }
    expect(catalogCollectionDecision({ ...sample, visibleTotal: 942 }, 1_000).accepted).toBe(false);
  });

  it("accepts verified native products without permitting reconciliation", () => {
    const sample = result(51, 56, false, "stream-exhausted");
    const candidate = { ...sample, normalizationRejected: 0, sourceCountMismatch: true };
    const proof = { expectedTotal: 56, products: result(52, 56).products };

    expect(catalogCollectionDecision(candidate, 1_000, proof)).toMatchObject({
      accepted: true, quality: "native_grid_accepted", completionTotal: 52, reconciliationEligible: false,
      coverage: 52 / 56
    });
    expect(catalogCollectionDecision(candidate, 1_000, { ...proof, expectedTotal: 55 }).accepted).toBe(false);
    expect(catalogCollectionDecision(candidate, 1_000, { ...proof, products: result(57, 57).products }).accepted).toBe(false);
    expect(catalogCollectionDecision(candidate, 1_000, { ...proof, products: sample.products.slice(1) }).accepted).toBe(false);
    expect(catalogCollectionDecision({ ...candidate, normalizationRejected: 1 }, 1_000, proof).accepted).toBe(false);
    expect(catalogCollectionDecision({ ...candidate, terminationReason: "timeout" }, 1_000, proof).accepted).toBe(false);
  });

  it("keeps a minimum coverage when both source streams end prematurely", () => {
    const candidate = {
      ...result(1, 100, false, "stream-exhausted"), normalizationRejected: 0, sourceCountMismatch: true
    };
    expect(catalogCollectionDecision(candidate, 800, { expectedTotal: 100, products: candidate.products }).accepted).toBe(false);
    expect(catalogCollectionDecision(candidate, 800, { expectedTotal: 100, products: result(84, 100).products }).accepted).toBe(false);
    expect(catalogCollectionDecision(candidate, 800, { expectedTotal: 100, products: result(85, 100).products })).toMatchObject({
      accepted: true, completionTotal: 85, reconciliationEligible: false
    });
  });

  it("does not accept a capped diagnostic run", () => {
    expect(catalogCollectionIssue(result(50, 15_000), 50)).not.toBeNull();
  });

  it("rejects unknown totals, stalled streams and normalization losses", () => {
    expect(catalogCollectionIssue(result(50, null), 50)).not.toBeNull();
    expect(catalogCollectionIssue(result(49, 50, false, "stream-exhausted"), 100)).not.toBeNull();
    expect(catalogCollectionIssue(result(50, 50, false), 100)).not.toBeNull();
  });

  it("preserves the rate limit reason even with products collected", () => {
    expect(catalogCollectionIssue({ ...result(50, 50), rateLimited: true, error: "HTTP 429" }, 100)).toBe("HTTP 429");
  });
});
