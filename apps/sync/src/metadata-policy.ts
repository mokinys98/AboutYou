import type { ProductDetailExtraction } from "@catalog/aboutyou-provider";

export type MetadataFailure = {
  kind: "retryable" | "blocked_schema";
  code: string;
};

type RunCounts = { claimed: number; complete: number; retryable: number; blocked_schema: number };

export function shouldStopMetadataBatch(counts: RunCounts): boolean {
  return counts.claimed >= 25 && counts.complete === 0 && counts.retryable + counts.blocked_schema >= 20;
}

export type MetadataContextAction = "continue" | "rotate-scheduled" | "recover-timeout" | "open-circuit";

export function metadataContextAction(input: {
  attemptsInContext: number;
  maxAttemptsInContext: number;
  timeoutThresholdReached: boolean;
  timeoutRecoveries: number;
  maxTimeoutRecoveries: number;
}): MetadataContextAction {
  if (input.timeoutThresholdReached) {
    return input.timeoutRecoveries + 1 >= input.maxTimeoutRecoveries ? "open-circuit" : "recover-timeout";
  }
  return input.attemptsInContext >= input.maxAttemptsInContext ? "rotate-scheduled" : "continue";
}

export function metadataRunFailed(counts: RunCounts, rateLimited: boolean, queuedTimeouts = 0): boolean {
  if (rateLimited || counts.blocked_schema > 0) return true;
  if (counts.retryable === 0) return false;
  // Only tolerate a small, durably requeued tail after substantial useful work.
  return queuedTimeouts !== counts.retryable || counts.complete < 100 ||
    queuedTimeouts > 6 || queuedTimeouts * 20 > counts.complete;
}

export function classifyMetadataExtraction(
  extraction: ProductDetailExtraction,
  expectedExternalId: string
): MetadataFailure | null {
  if (!extraction.rawPayload || !extraction.payloadHash) {
    return { kind: "retryable", code: "product_detail_payload_missing" };
  }
  if (extraction.sourceProductId !== expectedExternalId) {
    return { kind: "retryable", code: "product_detail_id_mismatch" };
  }
  if (extraction.schemaError) {
    return { kind: "blocked_schema", code: extraction.schemaError };
  }
  return null;
}
