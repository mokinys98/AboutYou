import type { CollectionResult, NativeCatalogGridResult } from "@catalog/aboutyou-provider";

export type CatalogCollectionDecision = {
  accepted: boolean;
  reconciliationEligible: boolean;
  quality: "exact" | "coverage_accepted" | "visible_total_accepted" | "native_grid_accepted" | "rejected";
  coverage: number | null;
  completionTotal: number | null;
  issue: string | null;
};

export const CATALOG_ACCEPTED_COVERAGE = 0.99;
const NATIVE_GRID_MIN_COVERAGE = 0.85;

export function isNativeGridCandidate(result: CollectionResult): boolean {
  return result.mode === "direct-stream" && result.terminationReason === "stream-exhausted" &&
    result.sourceCountMismatch === true && !result.rateLimited && result.normalizationRejected === 0;
}

// A near-complete result is accepted only when the direct stream explicitly
// reached its natural end. Timeout/stall/fallback results must remain retryable.
export function catalogCollectionDecision(
  result: CollectionResult, limit: number, nativeGrid?: Pick<NativeCatalogGridResult, "expectedTotal" | "products">
): CatalogCollectionDecision {
  const coverage = result.expectedTotal && result.expectedTotal > 0
    ? result.products.length / result.expectedTotal
    : null;
  const rejected = (issue: string): CatalogCollectionDecision => ({
    accepted: false, reconciliationEligible: false, quality: "rejected", coverage, completionTotal: null, issue
  });

  if (result.rateLimited) return rejected(result.error || "ABOUT YOU limited requests (HTTP 403/429).");
  if (result.expectedTotal === null || result.expectedTotal <= 0) {
    return rejected("The source did not provide a valid expected product total.");
  }
  if (result.expectedTotal > limit) {
    return rejected(`Collection limit reached: ${result.products.length}/${result.expectedTotal} (limit ${limit}).`);
  }
  if (result.products.length >= result.expectedTotal && result.complete) {
    return { accepted: true, reconciliationEligible: true, quality: "exact", coverage, completionTotal: result.expectedTotal, issue: null };
  }
  const exhausted = result.mode === "direct-stream" && result.terminationReason === "stream-exhausted";
  const acceptedCount = Math.ceil(result.expectedTotal * CATALOG_ACCEPTED_COVERAGE);
  if (exhausted && result.products.length >= acceptedCount) {
    return { accepted: true, reconciliationEligible: false, quality: "coverage_accepted", coverage, completionTotal: result.expectedTotal, issue: null };
  }

  const visibleTotal = result.visibleTotal;
  if (exhausted && (!result.error || result.sourceCountMismatch === true) && result.normalizationRejected === 0 &&
      typeof visibleTotal === "number" && Number.isSafeInteger(visibleTotal) &&
      visibleTotal > 0 && visibleTotal < result.expectedTotal &&
      result.products.length >= Math.ceil(visibleTotal * CATALOG_ACCEPTED_COVERAGE)) {
    return {
      accepted: true,
      reconciliationEligible: false,
      quality: "visible_total_accepted",
      coverage,
      completionTotal: visibleTotal,
      issue: null
    };
  }
  // The provider proves exact agreement between native response rows and the
  // rendered grid. Keep an independent floor so matching truncated streams
  // cannot make a nearly empty grid look like a complete listing.
  if (nativeGrid && isNativeGridCandidate(result) && nativeGrid.expectedTotal === result.expectedTotal &&
      nativeGrid.products.length >= Math.ceil(result.expectedTotal * NATIVE_GRID_MIN_COVERAGE) &&
      nativeGrid.products.length >= result.products.length &&
      nativeGrid.products.length <= result.expectedTotal) {
    return {
      accepted: true,
      reconciliationEligible: false,
      quality: "native_grid_accepted",
      coverage: nativeGrid.products.length / result.expectedTotal,
      completionTotal: nativeGrid.products.length,
      issue: null
    };
  }
  return rejected(result.error || `Incomplete collection: ${result.products.length}/${result.expectedTotal}.`);
}

export function catalogCollectionIssue(result: CollectionResult, limit: number): string | null {
  return catalogCollectionDecision(result, limit).issue;
}
