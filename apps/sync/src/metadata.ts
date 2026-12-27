import { chromium, type BrowserContext } from "playwright";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  PRODUCT_DETAIL_ENDPOINT,
  PRODUCT_DETAIL_PARSER_VERSION,
  fetchProductDetail
} from "@catalog/aboutyou-provider";
import { normalizeCategoryPath, normalizeColor, normalizeColorShade } from "@catalog/shared";
import {
  cleanupOldDiagnostics, diagnosticRow, summarizeBlockedSchema, uploadDiagnosticHtml, type BlockedSchemaRow
} from "./metadata-diagnostics";
import { archiveRawPayload, cleanupRawArtifacts } from "./metadata-artifacts";
import {
  classifyMetadataExtraction, metadataContextAction, metadataRunFailed, shouldStopMetadataBatch
} from "./metadata-policy";
import { withRetry } from "./sync-retry";
import { formatSyncError } from "./sync-errors";

const EnvSchema = z.object({
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  METADATA_SYNC_MAX_PRODUCTS: z.coerce.number().int().min(1).max(50_000).default(10_000),
  METADATA_SYNC_CLAIM_SIZE: z.coerce.number().int().min(1).max(100).default(25),
  METADATA_SYNC_CONCURRENCY: z.coerce.number().int().min(1).max(12).default(3),
  METADATA_SYNC_DELAY_MS: z.coerce.number().int().min(250).max(60_000).default(800),
  METADATA_SYNC_MAX_RUNTIME_MINUTES: z.coerce.number().int().min(1).max(70).default(60),
  METADATA_CONTEXT_MAX_ATTEMPTS: z.coerce.number().int().min(10).max(1_000).default(100),
  METADATA_CONTEXT_TIMEOUT_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
  METADATA_CONTEXT_RECOVERY_PAUSE_MS: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
  METADATA_MAX_CONTEXT_RECOVERIES: z.coerce.number().int().min(1).max(20).default(3),
  METADATA_DEBUG_HTML_LIMIT: z.coerce.number().int().min(0).max(100).default(20),
  METADATA_DEBUG_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  METADATA_RAW_SAMPLE_LIMIT: z.coerce.number().int().min(1).max(1000).default(750),
  METADATA_RAW_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  SYNC_HEADLESS: z.string().default("true").transform((value) => value !== "false")
});

type Claim = {
  id: string;
  source_id: string;
  external_id: string;
  name: string;
  brand: string;
  product_url: string;
  lease_token: string;
};

type Counters = {
  claimed: number;
  payload_ok: number;
  complete: number;
  source_absent: number;
  retryable: number;
  blocked_schema: number;
  source_unavailable: number;
  raw_archived: number;
  raw_archive_failed: number;
};

const env = EnvSchema.parse(process.env);
const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});
const counters: Counters = {
  claimed: 0, payload_ok: 0, complete: 0, source_absent: 0,
  retryable: 0, blocked_schema: 0, source_unavailable: 0,
  raw_archived: 0, raw_archive_failed: 0
};
const startedAt = Date.now();
try {
  const deleted = await cleanupOldDiagnostics(db, env.METADATA_DEBUG_RETENTION_DAYS);
  if (deleted) log("metadata_diagnostics_cleaned", { deleted });
} catch (error) {
  log("metadata_diagnostics_cleanup_failed", { error: safeErrorCode(error) });
}
try {
  const sampleCount = await withSupabaseRetry("refresh_product_raw_sample_members", () => db.rpc("refresh_product_raw_sample_members", {
    p_limit: env.METADATA_RAW_SAMPLE_LIMIT
  }));
  const deleted = await cleanupRawArtifacts(db, env.METADATA_RAW_RETENTION_DAYS);
  log("metadata_raw_sample_refreshed", { sample_count: sampleCount, deleted_artifacts: deleted });
} catch (error) {
  log("metadata_raw_sample_refresh_failed", { error: safeErrorCode(error) });
}
const deadline = startedAt + env.METADATA_SYNC_MAX_RUNTIME_MINUTES * 60_000;
let rateLimited = false;
let nextRequestAt = Date.now();
let systemicFailure = false;
let queuedTimeouts = 0;
let refreshRequestFailed = false;
let timeoutCircuitOpen = false;
let consecutiveTimeouts = 0;
let attemptsInContext = 0;
let timeoutRecoveries = 0;
let contextGeneration = 0;
let timeoutRotationRequested = false;
const failureCodes: Record<string, number> = {};

log("metadata_sync_started", {
  parser_version: PRODUCT_DETAIL_PARSER_VERSION,
  max_products: env.METADATA_SYNC_MAX_PRODUCTS,
  max_runtime_minutes: env.METADATA_SYNC_MAX_RUNTIME_MINUTES,
  request_delay_ms: env.METADATA_SYNC_DELAY_MS,
  context_max_attempts: env.METADATA_CONTEXT_MAX_ATTEMPTS,
  context_timeout_threshold: env.METADATA_CONTEXT_TIMEOUT_THRESHOLD,
  max_context_recoveries: env.METADATA_MAX_CONTEXT_RECOVERIES
});

await logBlockedSchemaSummary("before_sync");

const browser = await chromium.launch({ headless: env.SYNC_HEADLESS });
let debugHtmlSaved = 0;
let context: BrowserContext | null = null;
try {
  context = await createMetadataContext("initial");
  while (!rateLimited && !timeoutCircuitOpen && counters.claimed < env.METADATA_SYNC_MAX_PRODUCTS && Date.now() < deadline) {
    const remaining = env.METADATA_SYNC_MAX_PRODUCTS - counters.claimed;
    const data = await withSupabaseRetry("claim_product_detail_batch", () => db.rpc("claim_product_detail_batch", {
      p_parser_version: PRODUCT_DETAIL_PARSER_VERSION,
      p_limit: Math.min(env.METADATA_SYNC_CLAIM_SIZE, remaining),
      p_lease_minutes: 20
    }));
    const claims = (data ?? []) as Claim[];
    if (!claims.length) break;
    counters.claimed += claims.length;
    const sampleRows = await withSupabaseRetry("product_raw_sample_members", () => db.from("product_raw_sample_members")
      .select("product_id").in("product_id", claims.map((claim) => claim.id)));
    const sampleIds = new Set((sampleRows ?? []).map((row) => row.product_id as string));
    const activeContext = context;
    if (!activeContext) throw new Error("Metadata browser context is unavailable");

    await runPool(claims, env.METADATA_SYNC_CONCURRENCY, async (claim) => {
      if (rateLimited || timeoutCircuitOpen || timeoutRotationRequested ||
          attemptsInContext >= env.METADATA_CONTEXT_MAX_ATTEMPTS || Date.now() >= deadline) return;
      await waitForRequestSlot();
      if (rateLimited || timeoutCircuitOpen || timeoutRotationRequested ||
          attemptsInContext >= env.METADATA_CONTEXT_MAX_ATTEMPTS || Date.now() >= deadline) return;
      attemptsInContext += 1;
      let responseHtml: string | null = null;
      let httpStatus: number | null = null;
      let contentType: string | null = null;
      let finalUrl: string | null = null;
      try {
        let stage = "navigation";
        const response = await fetchProductDetail(activeContext, claim.product_url, undefined, {
          onNetworkEvent(event) {
            if (event.event === "navigation_finished" && stage === "navigation") stage = "waiting_for_detail";
            if (event.url?.endsWith("/" + PRODUCT_DETAIL_ENDPOINT)) stage = "detail_" + event.event;
          },
          onFailure(_page, error) {
            if (isProductDetailRequestTimeout(error)) {
              log("metadata_timeout_stage", { stage, context_generation: contextGeneration, attempts_in_context: attemptsInContext });
            }
          }
        });
        consecutiveTimeouts = 0;
        const status = response.status;
        httpStatus = status;
        contentType = response.contentType;
        finalUrl = response.finalUrl;
        responseHtml = response.html;
        if (status === 403 || status === 429) {
          rateLimited = true;
          await recordDiagnostic(claim, `http_${status}`, { httpStatus, contentType, finalUrl });
          await fail(claim, "rate_limited", `http_${status}`, status);
          return;
        }
        if (status === 404 || status === 410) {
          counters.source_unavailable += 1;
          await recordDiagnostic(claim, `http_${status}`, { httpStatus, contentType, finalUrl });
          await fail(claim, "source_unavailable", `http_${status}`, status);
          return;
        }
        if (status < 200 || status >= 400) {
          counters.retryable += 1;
          await recordDiagnostic(claim, `http_${status}`, { httpStatus, contentType, finalUrl });
          await fail(claim, "retryable", `http_${status}`, status);
          return;
        }

        const parsedFinalUrl = new URL(response.finalUrl);
        const finalProductId = parsedFinalUrl.pathname.match(/-(\d+)\/?$/)?.[1] ?? null;
        if (!parsedFinalUrl.pathname.startsWith("/p/") || finalProductId !== claim.external_id) {
          counters.source_unavailable += 1;
          await recordDiagnostic(claim, "product_detail_redirected", {
            httpStatus, contentType, finalUrl: parsedFinalUrl.toString()
          });
          await fail(claim, "source_unavailable", "product_detail_redirected", status);
          return;
        }

        const extraction = response.extraction;
        const extractionFailure = classifyMetadataExtraction(extraction, claim.external_id);
        if (extractionFailure) {
          counters[extractionFailure.kind === "blocked_schema" ? "blocked_schema" : "retryable"] += 1;
          await recordDiagnostic(claim, extractionFailure.code, {
            httpStatus, contentType, finalUrl, responseHtml
          }, extractionFailure.kind === "blocked_schema" ? {
            payload: extraction.rawPayload,
            payloadHash: extraction.payloadHash
          } : undefined);
          await fail(claim, extractionFailure.kind, extractionFailure.code, status);
          return;
        }
        if (!extraction.rawPayload || !extraction.payloadHash) {
          throw new Error("Validated product detail payload is missing");
        }
        counters.payload_ok += 1;

        const metadata = extraction.metadata;
        const sourceIsExact = metadata.categories[0]?.toLocaleLowerCase("lt") === "vyrams" && metadata.categories.length >= 2;
        const categoryPath = sourceIsExact ? normalizeCategoryPath(metadata.categories) : [];
        const result = {
          imageUrls: metadata.imageUrls,
          colorOriginal: metadata.colorOriginal,
          colorFamily: normalizeColor(metadata.colorOriginal),
          colorShade: normalizeColorShade(metadata.colorOriginal),
          sizes: metadata.sizeOptions.filter((option) => option.selectable).map((option) => option.label),
          otherSizes: unique(metadata.sizeOptions.flatMap((option) => option.group ? [option.group] : [])),
          materials: metadata.materials,
          patterns: metadata.patterns,
          features: metadata.features,
          styles: metadata.styles,
          productTypes: metadata.productTypes,
          isPremium: metadata.isPremium,
          categoryPath,
          categoriesExact: sourceIsExact,
          sections: metadata.sections,
          colorOptions: metadata.colorOptions.map((option, position) => ({ ...option, position })),
          sizeOptions: metadata.sizeOptions.map((option, position) => ({ ...option, position }))
        };
        const { error: completeError } = await db.rpc("complete_product_detail", {
          p_product_id: claim.id,
          p_lease_token: claim.lease_token,
          p_parser_version: PRODUCT_DETAIL_PARSER_VERSION,
          p_payload_hash: extraction.payloadHash,
          p_source_endpoint: PRODUCT_DETAIL_ENDPOINT,
          p_result: result
        });
        if (completeError) throw completeError;
        counters.complete += 1;
        if (sampleIds.has(claim.id)) {
          const archived = await archiveRawPayload(db, {
            productId: claim.id,
            payload: extraction.rawPayload,
            payloadHash: extraction.payloadHash,
            parserVersion: PRODUCT_DETAIL_PARSER_VERSION,
            sourceEndpoint: PRODUCT_DETAIL_ENDPOINT,
            kind: "success_sample"
          });
          counters[archived ? "raw_archived" : "raw_archive_failed"] += 1;
        }
        counters.source_absent += metadata.sections.filter((section) => section.status === "source_absent").length;
      } catch (error) {
        counters.retryable += 1;
        if (isProductDetailRequestTimeout(error)) {
          consecutiveTimeouts += 1;
          if (consecutiveTimeouts >= env.METADATA_CONTEXT_TIMEOUT_THRESHOLD) {
            timeoutRotationRequested = true;
            log("metadata_context_timeout_threshold_reached", {
              context_generation: contextGeneration,
              consecutive_timeouts: consecutiveTimeouts,
              threshold: env.METADATA_CONTEXT_TIMEOUT_THRESHOLD,
              attempts_in_context: attemptsInContext
            });
          }
        } else {
          consecutiveTimeouts = 0;
        }
        const code = safeErrorCode(error);
        try {
          await recordDiagnostic(claim, code, { httpStatus, contentType, finalUrl, responseHtml });
        } catch (diagnosticError) {
          log("metadata_diagnostic_record_failed", {
            external_id: claim.external_id,
            error: safeErrorCode(diagnosticError)
          });
        }
        try {
          const recorded = await fail(claim, "retryable", code, httpStatus);
          if (recorded && isProductDetailRequestTimeout(error)) queuedTimeouts += 1;
        } catch (failError) {
          log("metadata_product_failure_record_failed", {
            external_id: claim.external_id,
            error: safeErrorCode(failError)
          });
        }
      }
    }, () => !rateLimited && !timeoutCircuitOpen && !timeoutRotationRequested &&
      attemptsInContext < env.METADATA_CONTEXT_MAX_ATTEMPTS && Date.now() < deadline);

    const contextAction = metadataContextAction({
      attemptsInContext,
      maxAttemptsInContext: env.METADATA_CONTEXT_MAX_ATTEMPTS,
      timeoutThresholdReached: timeoutRotationRequested,
      timeoutRecoveries,
      maxTimeoutRecoveries: env.METADATA_MAX_CONTEXT_RECOVERIES
    });
    if (contextAction === "open-circuit") {
      timeoutRecoveries += 1;
      timeoutCircuitOpen = true;
      log("metadata_timeout_circuit_opened", {
        context_generation: contextGeneration,
        timeout_recoveries: timeoutRecoveries,
        max_context_recoveries: env.METADATA_MAX_CONTEXT_RECOVERIES,
        consecutive_timeouts: consecutiveTimeouts
      });
    }
    systemicFailure = timeoutCircuitOpen || shouldStopMetadataBatch(counters);
    if (rateLimited || systemicFailure || contextAction !== "continue" || Date.now() >= deadline) {
      await releaseClaimBatch(claims);
    }
    log("metadata_sync_checkpoint", {
      ...counters, context_generation: contextGeneration, attempts_in_context: attemptsInContext,
      consecutive_timeouts: consecutiveTimeouts, timeout_recoveries: timeoutRecoveries,
      context_action: contextAction
    });
    if (systemicFailure) {
      log("metadata_sync_systemic_failure", { ...counters, failure_codes: failureCodes });
      break;
    }
    if (rateLimited || Date.now() >= deadline) break;
    if (contextAction === "rotate-scheduled" || contextAction === "recover-timeout") {
      const reason = contextAction === "rotate-scheduled" ? "scheduled" : "timeout";
      if (contextAction === "recover-timeout") timeoutRecoveries += 1;
      log("metadata_context_rotation_started", {
        context_generation: contextGeneration, reason, attempts_in_context: attemptsInContext,
        consecutive_timeouts: consecutiveTimeouts, timeout_recoveries: timeoutRecoveries
      });
      await context.close().catch((error) => log("metadata_context_close_failed", { error: safeErrorCode(error) }));
      context = null;
      if (contextAction === "recover-timeout") {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= env.METADATA_CONTEXT_RECOVERY_PAUSE_MS) break;
        await sleep(env.METADATA_CONTEXT_RECOVERY_PAUSE_MS);
      }
      context = await createMetadataContext(reason);
    }
  }
} finally {
  await context?.close().catch(() => undefined);
  await browser.close();
}

if (counters.complete > 0) {
  try {
    const refreshVersion = await withSupabaseRetry("request_catalog_items_read_refresh", () => db.rpc("request_catalog_items_read_refresh"));
    log("catalog_read_model_refresh_requested", {
      products_updated: counters.complete,
      requested_version: refreshVersion
    });
  } catch (refreshRequestError) {
    refreshRequestFailed = true;
    log("catalog_read_model_refresh_request_failed", {
      products_updated: counters.complete,
      error: safeErrorCode(refreshRequestError)
    });
  }
}

const coverage = await withSupabaseRetry("product_detail_sync_summary", () => db.rpc("product_detail_sync_summary", {
  p_parser_version: PRODUCT_DETAIL_PARSER_VERSION
}));
log("metadata_sync_finished", {
  ...counters,
  parser_version: PRODUCT_DETAIL_PARSER_VERSION,
  rate_limited: rateLimited,
  systemic_failure: systemicFailure,
  timeout_circuit_open: timeoutCircuitOpen,
  consecutive_timeouts: consecutiveTimeouts,
  context_generation: contextGeneration,
  timeout_recoveries: timeoutRecoveries,
  failure_codes: failureCodes,
  duration_seconds: Math.round((Date.now() - startedAt) / 1_000),
  coverage
});
await logBlockedSchemaSummary("after_sync");
const backlog = (coverage as { retryable?: number } | null)?.retryable;
const smallBacklog = typeof backlog === "number" && backlog >= 0 && backlog <= 6;
if (systemicFailure || refreshRequestFailed ||
    metadataRunFailed(counters, rateLimited, smallBacklog ? queuedTimeouts : 0)) {
  process.exitCode = 1;
} else if (queuedTimeouts > 0) {
  console.warn(`::warning::${queuedTimeouts} product detail requests timed out and were queued for retry. Completed ${counters.complete}.`);
}

async function fail(
  claim: Claim,
  kind: "rate_limited" | "retryable" | "blocked_schema" | "source_unavailable",
  code: string,
  httpStatus: number | null
): Promise<boolean> {
  failureCodes[code] = (failureCodes[code] ?? 0) + 1;
  log("metadata_product_failed", { external_id: claim.external_id, kind, code, http_status: httpStatus });
  const { error } = await db.rpc("fail_product_detail", {
    p_product_id: claim.id,
    p_lease_token: claim.lease_token,
    p_error_kind: kind,
    p_error_code: code.slice(0, 200),
    p_http_status: httpStatus
  });
  if (error && !String(error.message).includes("lease is missing")) throw error;
  return !error;
}

type DiagnosticContext = {
  httpStatus: number | null;
  contentType: string | null;
  finalUrl: string | null;
  responseHtml?: string | null;
};

async function recordDiagnostic(
  claim: Claim,
  error: string,
  context: DiagnosticContext,
  raw?: { payload: Record<string, unknown> | null; payloadHash: string | null }
): Promise<void> {
  const checkedAt = new Date();
  if (raw?.payload && raw.payloadHash) {
    const archived = await archiveRawPayload(db, {
      productId: claim.id,
      payload: raw.payload,
      payloadHash: raw.payloadHash,
      parserVersion: PRODUCT_DETAIL_PARSER_VERSION,
      sourceEndpoint: PRODUCT_DETAIL_ENDPOINT,
      kind: "blocked_schema",
      errorCode: error,
      retentionDays: env.METADATA_RAW_RETENTION_DAYS,
      createdAt: checkedAt
    });
    counters[archived ? "raw_archived" : "raw_archive_failed"] += 1;
  }
  let htmlStoragePath: string | null = null;
  if (context.responseHtml && debugHtmlSaved < env.METADATA_DEBUG_HTML_LIMIT) {
    try {
      htmlStoragePath = await uploadDiagnosticHtml(db, claim.id, context.responseHtml, checkedAt);
      debugHtmlSaved += 1;
    } catch (uploadError) {
      log("metadata_diagnostic_html_upload_failed", {
        external_id: claim.external_id,
        error: safeErrorCode(uploadError)
      });
    }
  }

  const attempt = {
    externalId: claim.external_id,
    rawPayload: null,
    payloadHash: null,
    sourceEndpoint: PRODUCT_DETAIL_ENDPOINT,
    parserVersion: PRODUCT_DETAIL_PARSER_VERSION,
    metadataFound: false,
    error,
    httpStatus: context.httpStatus,
    contentType: context.contentType,
    responseSize: context.responseHtml === undefined || context.responseHtml === null
      ? null
      : Buffer.byteLength(context.responseHtml),
    finalUrl: context.finalUrl,
    responseHtml: context.responseHtml ?? null
  };
  const { error: insertError } = await db.from("product_sync_diagnostics")
    .insert(diagnosticRow(claim.id, attempt, htmlStoragePath, checkedAt));
  if (insertError) {
    log("metadata_diagnostic_insert_failed", {
      external_id: claim.external_id,
      error: insertError.message
    });
  }
}

async function waitForRequestSlot(): Promise<void> {
  const now = Date.now();
  const scheduledAt = Math.max(now, nextRequestAt);
  nextRequestAt = scheduledAt + env.METADATA_SYNC_DELAY_MS;
  if (scheduledAt > now) await sleep(scheduledAt - now);
}

async function createMetadataContext(reason: "initial" | "scheduled" | "timeout"): Promise<BrowserContext> {
  const created = await browser.newContext({ locale: "lt-LT", timezoneId: "Europe/Vilnius" });
  contextGeneration += 1;
  attemptsInContext = 0;
  consecutiveTimeouts = 0;
  timeoutRotationRequested = false;
  log("metadata_context_opened", { context_generation: contextGeneration, reason });
  return created;
}

async function releaseClaimBatch(claims: Claim[]): Promise<void> {
  const leaseToken = claims[0]?.lease_token;
  if (!leaseToken) return;
  try {
    await withSupabaseRetry("release_product_detail_claim", () => db.rpc("release_product_detail_claim", {
      p_lease_token: leaseToken
    }));
  } catch (error) {
    log("metadata_claim_release_failed", { error: safeErrorCode(error) });
  }
}

async function runPool<T>(
  items: T[], concurrency: number, task: (item: T) => Promise<void>, shouldContinue: () => boolean = () => true
): Promise<void> {
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length && shouldContinue()) {
      const item = items[cursor++];
      if (item === undefined) break;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function unique(values: string[]): string[] { return [...new Set(values)]; }
function safeErrorCode(error: unknown): string {
  const value = formatSyncError(error);
  return `request_failed:${value}`.replace(/\s+/g, " ").slice(0, 200);
}

function isProductDetailRequestTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "product_detail_request_timeout";
}
type SupabaseResult<T> = { data: T; error: unknown | null };

async function withSupabaseRetry<T>(
  operationName: string,
  operation: () => PromiseLike<SupabaseResult<T>>
): Promise<T> {
  return withRetry(operationName, async () => {
    const result = await operation();
    if (result.error) throw result.error;
    return result.data;
  }, {
    onRetry: ({ attempt, delayMs, error }) => log("metadata_supabase_retry", {
      operation: operationName,
      attempt,
      delay_ms: delayMs,
      error
    })
  });
}

function log(event: string, values: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...values }));
}

async function logBlockedSchemaSummary(stage: "before_sync" | "after_sync"): Promise<void> {
  const pageSize = 1_000;
  const rows: BlockedSchemaRow[] = [];
  for (let from = 0; ; from += pageSize) {
    try {
      const data = await withSupabaseRetry("product_detail_sync_blocked_summary", () => db.from("product_detail_sync")
        .select("last_error_code,products!inner(external_id,name,product_url,active)")
        .eq("status", "blocked_schema")
        .eq("parser_version", PRODUCT_DETAIL_PARSER_VERSION)
        .eq("products.active", true)
        .order("product_id")
        .range(from, from + pageSize - 1));
      rows.push(...(data as unknown as BlockedSchemaRow[]));
      if ((data?.length ?? 0) < pageSize) break;
    } catch (error) {
      log("metadata_blocked_schema_summary_failed", { stage, error: safeErrorCode(error) });
      return;
    }
  }
  log("metadata_blocked_schema_summary", {
    stage,
    total: rows.length,
    groups: summarizeBlockedSchema(rows)
  });
}
