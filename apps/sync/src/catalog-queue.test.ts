import { beforeEach, describe, expect, it, vi } from "vitest";

const queueMocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  launch: vi.fn(),
  collect: vi.fn(),
  collectNative: vi.fn()
}));

vi.mock("playwright", () => ({ chromium: { launch: queueMocks.launch } }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ rpc: queueMocks.rpc }) }));
vi.mock("@catalog/aboutyou-provider", () => ({
  AboutYouRateLimitError: class AboutYouRateLimitError extends Error {},
  NativeCatalogRateLimitError: class NativeCatalogRateLimitError extends Error {},
  NATIVE_CATALOG_GRID_MAX_PRODUCTS: 800,
  NATIVE_CATALOG_GRID_TIMEOUT_MS: 30_000,
  collectAboutYouTarget: queueMocks.collect,
  collectNativeCatalogGrid: queueMocks.collectNative
}));

import { CATALOG_DB_BATCH_SIZE, CatalogQueueEnvSchema, retryDelayMinutes, runCatalogQueue } from "./catalog-queue";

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
    { saved: 51, prices: "", expectedTotal: 56 },
    { saved: 0, prices: "", expectedTotal: 56 },
    { saved: 51, prices: "?prices=0-3500", expectedTotal: 51 }
  ])("completes a verified result with $saved new writes and price filter '$prices'", async ({ saved, prices, expectedTotal }) => {
    const url = "https://www.aboutyou.lt/c/vyrams/aksesuarai/pirstines-87814" + prices;
    const ids = Array.from({ length: 51 }, (_, index) => String(index + 1));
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
      products: ids.map((externalId) => ({
        externalId, name: "Product", productTypes: [], categories: [],
        productUrl: `https://www.aboutyou.lt/p/product-${externalId}`
      }))
    });
    queueMocks.collectNative.mockResolvedValue({ ids, nativeResponseCount: 2 });
    queueMocks.rpc
      .mockResolvedValue({ data: [], error: null })
      .mockResolvedValueOnce({ data: [{
        task_id: "task-1", lease_token: "lease-1", cycle_id: "cycle-1",
        target_kind: "category", target_label: "Pirštinės", part_url: url, attempt: 1
      }], error: null })
      .mockResolvedValueOnce({ data: saved, error: null })
      .mockResolvedValueOnce({ data: "succeeded", error: null });

    await runCatalogQueue(queueEnv());

    if (expectedTotal === 51) expect(queueMocks.collectNative).not.toHaveBeenCalled();
    else expect(queueMocks.collectNative).toHaveBeenCalledWith(context, url, expect.objectContaining({ maxProducts: 800 }));
    expect(queueMocks.rpc).toHaveBeenCalledWith("finish_catalog_collection_task_with_coverage", expect.objectContaining({
      p_complete: true, p_expected_total: expectedTotal, p_collected_count: 51,
      p_completion_total: 51, p_reconciliation_eligible: false
    }));
    expect(queueMocks.rpc).toHaveBeenCalledWith("request_catalog_items_read_refresh");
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
