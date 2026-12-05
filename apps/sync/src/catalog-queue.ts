import { chromium, type BrowserContext, type Page } from "playwright";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  AboutYouRateLimitError, NativeCatalogRateLimitError, collectAboutYouTarget, collectNativeCatalogGrid,
  NATIVE_CATALOG_GRID_MAX_PRODUCTS, NATIVE_CATALOG_GRID_TIMEOUT_MS
} from "@catalog/aboutyou-provider";
import { normalizeCategoryPath, type Product } from "@catalog/shared";
import { inferFallbackCategoryPath, resolveFallbackCategory } from "./category-classifier";
import { saveCatalogBatchResilient, type CatalogBatchFailureEvent } from "./catalog-batches";
import { formatSyncError } from "./sync-errors";
import { catalogCollectionDecision, isNativeGridCandidate } from "./catalog-policy";

type QueueDb = {
  rpc: (name: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown | null }>;
};

export const CatalogQueueEnvSchema = z.object({
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  SYNC_MAX_PRODUCTS: z.coerce.number().int().min(1).max(15_000).default(15_000),
  SYNC_TARGET_LABEL: z.string().default(""),
  SYNC_COLLECTION_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(600_000).default(480_000),
  SYNC_WORK_BUDGET_MS: z.coerce.number().int().min(60_000).max(720_000).default(600_000),
  SYNC_HEADLESS: z.string().default("true").transform((value) => value !== "false")
});
export type CatalogQueueEnv = z.infer<typeof CatalogQueueEnvSchema>;
export const CATALOG_DB_BATCH_SIZE = 100;

type ClaimedTask = {
  task_id: string; lease_token: string; cycle_id: string; sync_run_id: string;
  target_id: string; source_id: string; target_label: string; target_kind: "category" | "brand" | "search";
  part_key: string; part_url: string; attempt: number; lease_until: string;
};

export function retryDelayMinutes(attempt: number): 5 | 15 | 60 {
  return attempt <= 1 ? 5 : attempt === 2 ? 15 : 60;
}

export async function runCatalogQueue(env: CatalogQueueEnv): Promise<void> {
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }) as unknown as QueueDb;
  const startedAt = Date.now();
  const deadline = startedAt + env.SYNC_WORK_BUDGET_MS;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  let wroteProducts = false;
  let refreshNeeded = false;
  let claimedCount = 0;
  logEvent("catalog_queue_worker_started", { work_budget_ms: env.SYNC_WORK_BUDGET_MS, product_limit: env.SYNC_MAX_PRODUCTS });
  try {
    browser = await chromium.launch({ headless: env.SYNC_HEADLESS });
    while (Date.now() < deadline) {
      if (deadline - Date.now() < 60_000) break;
      const { data, error } = await db.rpc("claim_catalog_collection_task", { p_target_label: env.SYNC_TARGET_LABEL });
      if (error) throw error;
      const task = Array.isArray(data) ? data[0] as ClaimedTask | undefined : undefined;
      if (!task) {
        logEvent("catalog_queue_no_runnable_task", { target_label: env.SYNC_TARGET_LABEL || null });
        break;
      }
      claimedCount += 1;
      const remainingMs = deadline - Date.now();
      if (remainingMs < 60_000) {
        await finishTask(db, task, { error: "Darbo biudžetas baigėsi prieš pradedant rinkimą." });
        break;
      }
      const rateLimited = await collectTask(
        db, browser, task, env, Math.min(env.SYNC_COLLECTION_TIMEOUT_MS, remainingMs - 30_000), deadline,
        (savedCount) => {
          wroteProducts ||= savedCount > 0;
          refreshNeeded = true;
        }
      );
      if (rateLimited) break;
    }
  } finally {
    if (refreshNeeded) await refreshCatalogItemsReadModel(db);
    await browser?.close();
    logEvent("catalog_queue_worker_finished", { claimed_tasks: claimedCount, wrote_products: wroteProducts, duration_ms: Date.now() - startedAt });
  }
}

async function collectTask(
  db: QueueDb, browser: Awaited<ReturnType<typeof chromium.launch>>,
  task: ClaimedTask, env: CatalogQueueEnv, timeoutMs: number, deadline: number,
  onProductsPersisted: (count: number) => void
): Promise<boolean> {
  let context: BrowserContext | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let rawExpectedTotal: number | null = null;
  let visibleTotal: number | null = null;
  try {
    logEvent("catalog_queue_task_started", { task_id: task.task_id, cycle_id: task.cycle_id, target: task.target_label, part: task.part_key, attempt: task.attempt });
    context = await browser.newContext({ locale: "lt-LT", timezoneId: "Europe/Vilnius" });
    const page = await context.newPage();
    attachPageDiagnostics(page, task);
    heartbeat = setInterval(() => {
      void db.rpc("renew_catalog_collection_lease", { p_task_id: task.task_id, p_lease_token: task.lease_token })
        .then(({ error }) => { if (error) logEvent("catalog_queue_lease_renew_failed", { task_id: task.task_id, error: safeError(error) }); });
    }, 30_000);
    heartbeat.unref();
    const result = await collectAboutYouTarget(page, task.part_url, {
      maxProducts: env.SYNC_MAX_PRODUCTS,
      timeoutMs,
      directStream: true,
      allowScrollFallback: false,
      onProgress: (progress) => logEvent("catalog_queue_progress", { task_id: task.task_id, ...progress }),
      onDiagnostic: ({ event, at, ...details }) => logEvent("aboutyou_collection_diagnostic", { task_id: task.task_id, cycle_id: task.cycle_id, collection_event: event, collection_event_at: at, ...details })
    });
    rawExpectedTotal = result.expectedTotal;
    visibleTotal = result.visibleTotal ?? null;
    const products = mapProducts(result.products, task);
    let saved = 0;
    for (const [index, batch] of chunks(products, CATALOG_DB_BATCH_SIZE).entries()) {
      const batchResult = await saveCatalogBatchResilient({
        items: batch,
        save: async (items) => {
          const { data, error } = await db.rpc("record_catalog_collection_page", {
            p_task_id: task.task_id, p_lease_token: task.lease_token, p_page_number: index + 1,
            p_page_key: pageKey(items), p_products: items
          });
          if (error) throw error;
          const savedCount = Number(data ?? 0);
          // A zero return can confirm a commit whose earlier response was lost.
          onProductsPersisted(savedCount);
          return savedCount;
        },
        maxRetryAttempts: 1,
        splitStatementTimeouts: true,
        minimumSplitSize: 25,
        onFailure: (event: CatalogBatchFailureEvent) => logEvent("catalog_queue_batch_failed", {
          task_id: task.task_id, cycle_id: task.cycle_id, batch_index: index, ...event
        })
      });
      if (batchResult.rejected.length > 0) {
        throw new Error(`Catalog batch contained ${batchResult.rejected.length} rejected products.`);
      }
      saved += batchResult.saved;
    }
    const collection = { ...result, products };
    let decision = catalogCollectionDecision(collection, env.SYNC_MAX_PRODUCTS);
    const nativeProductLimit = Math.min(env.SYNC_MAX_PRODUCTS, NATIVE_CATALOG_GRID_MAX_PRODUCTS);
    if (!decision.accepted && isNativeGridCandidate(collection)
      && rawExpectedTotal !== null && rawExpectedTotal > 0 && rawExpectedTotal <= nativeProductLimit
      && deadline - Date.now() >= NATIVE_CATALOG_GRID_TIMEOUT_MS + 30_000) {
      await page.close().catch(() => undefined);
      const proof = await collectNativeCatalogGrid(context, task.part_url, {
        maxProducts: nativeProductLimit,
        onDiagnostic: ({ event, reason }) => {
          if (event === "native_grid_inconclusive") {
            logEvent("catalog_queue_native_grid_inconclusive", { task_id: task.task_id, reason });
          }
        }
      });
      if (proof) decision = catalogCollectionDecision(collection, env.SYNC_MAX_PRODUCTS, proof.ids);
      logEvent("catalog_queue_native_grid_checked", {
        task_id: task.task_id, native_product_count: proof?.ids.length ?? null,
        native_response_count: proof?.nativeResponseCount ?? null,
        matched: decision.quality === "native_grid_accepted"
      });
    }
    // A product can change prices between the collection of two filtered parts.
    const reconciliationEligible = decision.reconciliationEligible && !new URL(task.part_url).searchParams.has("prices");
    const status = await finishTask(db, task, {
      complete: decision.accepted, expectedTotal: result.expectedTotal,
      collectedCount: products.length, pagesCount: result.pages, error: decision.issue,
      rateLimited: result.rateLimited, retryAfterSeconds: result.retryAfterSeconds,
      completionTotal: decision.completionTotal, reconciliationEligible
    });
    logEvent("catalog_queue_task_finished", {
      task_id: task.task_id, cycle_id: task.cycle_id, status, saved, collected: products.length,
      expected_total: result.expectedTotal,
      visible_total: result.visibleTotal ?? null, completion_total: decision.completionTotal,
      pages: result.pages, mode: result.mode,
      termination_reason: result.terminationReason, completion_quality: decision.quality,
      reconciliation_eligible: reconciliationEligible, coverage: decision.coverage, issue: decision.issue
    });
    return result.rateLimited ?? false;
  } catch (error) {
    const rateLimited = error instanceof AboutYouRateLimitError || error instanceof NativeCatalogRateLimitError;
    const message = safeError(error);
    const status = await finishTask(db, task, {
      error: message, rateLimited, expectedTotal: rawExpectedTotal,
      retryAfterSeconds: error instanceof NativeCatalogRateLimitError ? error.retryAfterSeconds : null
    }).catch((finishError) => {
      logEvent("catalog_queue_finish_failed", { task_id: task.task_id, error: safeError(finishError) });
      return "finish_failed";
    });
    logEvent("catalog_queue_task_failed", {
      task_id: task.task_id, cycle_id: task.cycle_id, status, rate_limited: rateLimited,
      expected_total: rawExpectedTotal, visible_total: visibleTotal, completion_total: null, error: message
    });
    return rateLimited;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await context?.close().catch(() => undefined);
  }
}

async function refreshCatalogItemsReadModel(db: QueueDb): Promise<void> {
  try {
    const { error } = await db.rpc("cleanup_price_history");
    if (error) logEvent("catalog_price_history_cleanup_failed", { error: safeError(error) });
  } catch (error) {
    logEvent("catalog_price_history_cleanup_failed", { error: safeError(error) });
  }

  try {
    const { data: version, error } = await db.rpc("request_catalog_items_read_refresh");
    if (error) logEvent("catalog_read_model_refresh_request_failed", { error: safeError(error) });
    else logEvent("catalog_read_model_refresh_requested", { requested_version: version });
  } catch (error) {
    logEvent("catalog_read_model_refresh_request_failed", { error: safeError(error) });
  }
}

async function finishTask(
  db: QueueDb, task: ClaimedTask,
  result: {
    complete?: boolean; expectedTotal?: number | null; collectedCount?: number; pagesCount?: number;
    error: string | null; rateLimited?: boolean; retryAfterSeconds?: number | null;
    completionTotal?: number | null; reconciliationEligible?: boolean;
  }
): Promise<string> {
  const { data, error: finishError } = await db.rpc("finish_catalog_collection_task_with_coverage", {
    p_task_id: task.task_id, p_lease_token: task.lease_token, p_complete: result.complete ?? false,
    p_expected_total: result.expectedTotal ?? null, p_collected_count: result.collectedCount ?? 0, p_pages_count: result.pagesCount ?? 0,
    p_error: result.error, p_rate_limited: result.rateLimited ?? false, p_retry_after_seconds: result.retryAfterSeconds ?? null,
    p_completion_total: result.completionTotal ?? null, p_reconciliation_eligible: result.reconciliationEligible ?? false
  });
  if (finishError) throw finishError;
  return String(data);
}

function mapProducts(products: Product[], task: ClaimedTask): Product[] {
  return products.map((product) => {
    const sourceCategories = product.categories;
    const sourceIsExact = sourceCategories[0]?.toLocaleLowerCase("lt") === "vyrams" && sourceCategories.length >= 2;
    const fallbackRoot = resolveFallbackCategory(product.name, product.productTypes, task.target_kind === "category" ? task.target_label : undefined);
    const inferredPath = inferFallbackCategoryPath(product.name, product.productTypes);
    const categoryPath = sourceIsExact ? normalizeCategoryPath(sourceCategories)
      : inferredPath.length ? inferredPath : fallbackRoot ? normalizeCategoryPath(sourceCategories, fallbackRoot) : [];
    return { ...product, categories: categoryPath.slice(1), categoryPath, categoriesExact: sourceIsExact };
  });
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}
function pageKey(products: Product[]): string {
  return createHash("sha256").update(products.map((product) => product.externalId).sort().join(",")).digest("hex");
}
function safeError(error: unknown): string { return formatSyncError(error); }
function logEvent(event: string, details: Record<string, unknown> = {}): void { console.log(JSON.stringify({ event, at: new Date().toISOString(), ...details })); }
function attachPageDiagnostics(page: Page, task: ClaimedTask): void {
  page.on("response", (response) => {
    if (response.status() < 400) return;
    logEvent("catalog_browser_response", { task_id: task.task_id, status: response.status(), resource_type: response.request().resourceType(), url: safeNetworkUrl(response.url()) });
  });
  page.on("requestfailed", (request) => logEvent("catalog_browser_request_failed", { task_id: task.task_id, resource_type: request.resourceType(), error: request.failure()?.errorText ?? "unknown", url: safeNetworkUrl(request.url()) }));
}
function safeNetworkUrl(value: string): string { try { const url = new URL(value); return `${url.origin}${url.pathname}`; } catch { return value.slice(0, 300); } }
