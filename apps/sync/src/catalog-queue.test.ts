import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

const queueMocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  launch: vi.fn(),
  collect: vi.fn(),
  collectNative: vi.fn()
}));

vi.mock("playwright", () => ({ chromium: { launch: queueMocks.launch } }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ rpc: queueMocks.rpc, from: queueMocks.from }) }));
vi.mock("@catalog/aboutyou-provider", () => ({
  AboutYouRateLimitError: class AboutYouRateLimitError extends Error {},
  NativeCatalogRateLimitError: class NativeCatalogRateLimitError extends Error {
    constructor(readonly status: number, readonly retryAfterSeconds: number) {
      super(`HTTP ${status}`);
    }
  },
  NATIVE_CATALOG_GRID_MAX_PRODUCTS: 1_800,
  NATIVE_CATALOG_GRID_TIMEOUT_MS: 30_000,
  collectAboutYouTarget: queueMocks.collect,
  collectNativeCatalogGrid: queueMocks.collectNative
}));

import { CATALOG_DB_BATCH_SIZE, CatalogQueueEnvSchema, retryDelayMinutes, runCatalogQueue } from "./catalog-queue";
import { NativeCatalogRateLimitError } from "@catalog/aboutyou-provider";

beforeEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("catalog queue retry policy", () => {
  it("uses bounded backoff before a task is blocked by the database after attempt five", () => {
    expect([1, 2, 3, 4, 5].map(retryDelayMinutes)).toEqual([5, 15, 60, 60, 60]);
  });

  it("collects the full supported target and starts with database-safe batches", () => {
    const env = CatalogQueueEnvSchema.parse({
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key"
    });
    expect(env.SYNC_MAX_PRODUCTS).toBe(15_000);
    expect(CATALOG_DB_BATCH_SIZE).toBe(100);
  });

  it("does not claim a task with less than 60 seconds left in the work budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    queueMocks.launch.mockImplementation(async () => {
      vi.setSystemTime(new Date(60_001));
      return { close: vi.fn().mockResolvedValue(undefined) };
    });

    await runCatalogQueue(queueEnv({ SYNC_WORK_BUDGET_MS: 120_000 }));

    expect(queueMocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { saved: 51, prices: "", expectedTotal: 56, nativeOutcome: "accepted" },
    { saved: 0, prices: "", expectedTotal: 56, nativeOutcome: "accepted" },
    { saved: 51, prices: "", expectedTotal: 56, nativeOutcome: "inconclusive" },
    { saved: 0, prices: "", expectedTotal: 592, nativeOutcome: "inconclusive" },
    { saved: 0, prices: "", expectedTotal: 1704, nativeOutcome: "inconclusive" },
    { saved: 51, prices: "", expectedTotal: 56, nativeOutcome: "changed-total" },
    { saved: 51, prices: "", expectedTotal: 56, nativeOutcome: "replacement-deferred" },
    { saved: 51, prices: "", expectedTotal: 56, nativeOutcome: "compatible-retry" },
    { saved: 51, prices: "", expectedTotal: 56, nativeOutcome: "split-compatible-retry" },
    { saved: 51, prices: "", expectedTotal: 56, nativeOutcome: "rate-limited" },
    { saved: 51, prices: "", expectedTotal: 51, nativeOutcome: "exact-after-native-write" },
    { saved: 51, prices: "?prices=0-3500", expectedTotal: 51, nativeOutcome: "skipped" },
    { saved: 51, prices: "?brand=tommy-jeans-plus-80543", expectedTotal: 51, nativeOutcome: "skipped", partKey: "brand-80543" },
    { saved: 51, prices: "?brand=tommy-jeans-plus-80543", expectedTotal: 51, nativeOutcome: "skipped", partKey: "root", reconcile: true }
  ])("handles native verification '$nativeOutcome' with $saved new writes and query '$prices'", async ({ saved, prices, expectedTotal, nativeOutcome, partKey = "root", reconcile = false }) => {
    const url = "https://www.aboutyou.lt/c/vyrams/aksesuarai/pirstines-87814" + prices;
    const ids = Array.from({ length: 51 }, (_, index) => String(index + 1).padStart(2, "0"));
    const makeProduct = (externalId: string) => ({
      externalId, name: "Product", productTypes: [], categories: [],
      productUrl: `https://www.aboutyou.lt/p/product-${externalId}`
    });
    const context = {
      newPage: vi.fn().mockResolvedValue({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }),
      close: vi.fn().mockResolvedValue(undefined)
    };
    queueMocks.launch.mockResolvedValue({
      newContext: vi.fn().mockResolvedValue(context),
      close: vi.fn().mockResolvedValue(undefined)
    });
    queueMocks.collect.mockResolvedValue({
      expectedTotal, visibleTotal: expectedTotal - 1, sourceCountMismatch: expectedTotal !== 51, normalizationRejected: 0,
      complete: expectedTotal === 51, pages: 2, mode: "direct-stream", terminationReason: "stream-exhausted",
      products: ids.map(makeProduct)
    });
    const nativeIds = [...ids.slice(1), "99"];
    const key = (productIds: string[]) => createHash("sha256").update([...productIds].sort().join(",")).digest("hex");
    const previouslySavedKey = key(nativeIds);
    const splitBatch = [nativeIds.slice(0, 26), nativeIds.slice(26)];
    const splitRetry = nativeOutcome === "split-compatible-retry";
    const earlierPageKey = splitRetry ? "native:" + key(splitBatch[0]!)
      : nativeOutcome === "compatible-retry" ? previouslySavedKey : "native:unrelated-page-key";
    const earlierPages = async () => ({ data: [{ page_key: earlierPageKey }], error: null });
    queueMocks.from.mockReturnValue({
      select: () => ({ eq: () => ({ limit: earlierPages, like: () => ({ limit: earlierPages }) }) })
    });
    if (nativeOutcome === "rate-limited") {
      queueMocks.collectNative.mockRejectedValue(new NativeCatalogRateLimitError(429, 4_000));
    } else if (nativeOutcome === "inconclusive") {
      queueMocks.collectNative.mockResolvedValue(null);
    } else {
      queueMocks.collectNative.mockResolvedValue({
        ids: nativeIds, products: [...nativeIds].reverse().map(makeProduct), nativeResponseCount: 3,
        expectedTotal: nativeOutcome === "changed-total" ? 57 : expectedTotal
      });
    }
    const isRetry = splitRetry || ["replacement-deferred", "compatible-retry", "exact-after-native-write"].includes(nativeOutcome);
    let taskClaimed = false;
    queueMocks.rpc.mockImplementation(async (name: string) => {
      if (name === "claim_catalog_collection_task") {
        if (taskClaimed) return { data: [], error: null };
        taskClaimed = true;
        return { data: [{
          task_id: "task-1", lease_token: "lease-1", cycle_id: "cycle-1",
          target_kind: "category", target_label: "Pirštinės", part_key: partKey, part_url: url, attempt: isRetry ? 2 : 1
        }], error: null };
      }
      if (name === "record_catalog_collection_page") return { data: saved, error: null };
      return { data: null, error: null };
    });

    await runCatalogQueue(queueEnv());

    if (expectedTotal === 51) expect(queueMocks.collectNative).not.toHaveBeenCalled();
    else expect(queueMocks.collectNative).toHaveBeenCalledWith(context, url, expect.objectContaining({
      maxProducts: 1_800, timeoutMs: expectedTotal === 1704 ? 147_000 : expectedTotal === 592 ? 59_500 : 30_000
    }));
    const usesNative = splitRetry || nativeOutcome === "accepted" || nativeOutcome === "compatible-retry";
    const complete = usesNative || nativeOutcome === "skipped";
    if (complete) {
      const expectedBatches = splitRetry ? splitBatch : [usesNative ? nativeIds : ids];
      for (const batch of expectedBatches) {
        expect(queueMocks.rpc).toHaveBeenCalledWith("record_catalog_collection_page", expect.objectContaining({
          p_products: batch.map((externalId) => expect.objectContaining({ externalId })),
          p_page_key: usesNative && nativeOutcome !== "compatible-retry" ? "native:" + key(batch) : key(batch)
        }));
      }
      expect(queueMocks.rpc.mock.calls.filter(([name]) => name === "record_catalog_collection_page"))
        .toHaveLength(expectedBatches.length);
      expect(queueMocks.rpc).toHaveBeenCalledWith("request_catalog_items_read_refresh");
    } else {
      expect(queueMocks.rpc).not.toHaveBeenCalledWith("record_catalog_collection_page", expect.anything());
      expect(queueMocks.rpc).not.toHaveBeenCalledWith("request_catalog_items_read_refresh");
    }
    expect(queueMocks.rpc).toHaveBeenCalledWith("finish_catalog_collection_task_with_coverage", expect.objectContaining({
      p_complete: complete, p_expected_total: expectedTotal, p_collected_count: complete ? 51 : 0,
      p_pages_count: usesNative ? 3 : 2,
      p_completion_total: complete ? 51 : null, p_reconciliation_eligible: reconcile,
      p_rate_limited: nativeOutcome === "rate-limited", p_retry_after_seconds: nativeOutcome === "rate-limited" ? 4_000 : null
    }));
  });

  it("refreshes committed products after a later batch and claim failure", async () => {
    const task = {
      task_id: "task-1", lease_token: "lease-1", cycle_id: "cycle-1", sync_run_id: "run-1",
      target_id: "target-1", source_id: "source-1", target_label: "Aksesuarai", target_kind: "category",
      part_key: "part-1", part_url: "https://www.aboutyou.lt/c/aksesuarai", attempt: 1,
      lease_until: new Date(Date.now() + 300_000).toISOString()
    };
    const claimFailure = new Error("next claim failed");
    const browser = {
      close: vi.fn().mockResolvedValue(undefined),
      newContext: vi.fn().mockResolvedValue({
        newPage: vi.fn().mockResolvedValue({ on: vi.fn() }),
        close: vi.fn().mockResolvedValue(undefined)
      })
    };
    queueMocks.launch.mockResolvedValue(browser);
    queueMocks.collect.mockResolvedValue({
      expectedTotal: 101, visibleTotal: 101, complete: true, pages: 2, mode: "direct-stream",
      terminationReason: "stream-exhausted",
      products: Array.from({ length: 101 }, (_, index) => ({
        externalId: `product-${index}`, name: `Product ${index}`, productTypes: [], categories: [],
        productUrl: `https://www.aboutyou.lt/p/product-${index}`
      }))
    });

    queueMocks.rpc.mockImplementation(async (name: string) => {
      if (name === "claim_catalog_collection_task") {
        if (queueMocks.rpc.mock.calls.filter(([rpcName]) => rpcName === name).length === 1) return { data: [task], error: null };
        throw claimFailure;
      }
      if (name === "record_catalog_collection_page") {
        const pageNumber = queueMocks.rpc.mock.calls.filter(([rpcName]) => rpcName === name).length;
        if (pageNumber === 1) return { data: 100, error: null };
        return { data: null, error: { code: "23505", message: "rejected product" } };
      }
      if (name === "finish_catalog_collection_task_with_coverage") return { data: "retry", error: null };
      if (name === "cleanup_price_history") throw new Error("cleanup failed");
      if (name === "request_catalog_items_read_refresh") return { data: 42, error: null };
      throw new Error(`Unexpected RPC: ${name}`);
    });

    await expect(runCatalogQueue(queueEnv())).rejects.toBe(claimFailure);

    const rpcNames = queueMocks.rpc.mock.calls.map(([name]) => name);
    expect(rpcNames).toContain("request_catalog_items_read_refresh");
    expect(rpcNames.filter((name) => name === "request_catalog_items_read_refresh")).toHaveLength(1);
    expect(rpcNames.indexOf("cleanup_price_history")).toBeLessThan(rpcNames.indexOf("request_catalog_items_read_refresh"));
  });
});

function queueEnv(overrides: Record<string, unknown> = {}) {
  return CatalogQueueEnvSchema.parse({
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
    ...overrides
  });
}
