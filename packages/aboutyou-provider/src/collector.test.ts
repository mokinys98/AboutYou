import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Execute the real userscript functions, with deterministic transport and state.
const source = ts.createSourceFile("collector.js", readFileSync(new URL("../../../aboutyou-price-sort.user.js", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function implementation(name: string): string {
  let found = "";
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!found) throw new Error(`Missing collector function: ${name}`);
  return found;
}

function harness(overrides: Record<string, unknown> = {}) {
  const state = {
    products: new Map([["1", { productId: "1" }]]), collectionTarget: 10,
    loadingAll: false, stopLoading: false, cards: [],
    stream: {
      nextState: new Uint8Array([1]), total: 10, visibleTotal: null, visibleTotalCandidate: null,
      visibleTotalResponseCount: 0, visibleTotalResponseIds: new Set(), visibleTotalInvalid: false,
      visibleTotalConflict: false, collectionStarted: false, completenessError: "", pages: 0,
      directError: "", exhausted: false, networkInitialized: true, fallbackComplete: false,
      rateLimited: false, stopped: false
    }
  };
  const context = {
    STATE: state, Uint8Array, AbortController, setTimeout, clearTimeout,
    TextDecoder,
    DIRECT_REQUEST_TIMEOUT_MS: 10, DIRECT_ALL_MAX_PAGES: 200, MAX_TRAVERSAL_NODES: 100_000,
    AUTOMATION_MODE: false, recordDiagnostic: vi.fn(),
    parseInitialState: vi.fn(), scanCards: vi.fn(), sleep: async () => {},
    renderResults: vi.fn(), updateStatus: vi.fn(), safeDiagnosticError: String,
    productFromTile: (item: unknown) => item,
    upsertProduct: (item: { productId: string }) => { if (item.productId) state.products.set(String(item.productId), item); },
    rememberProductStreamState: (data: { nextState?: Uint8Array }) => { if (data.nextState?.length) state.stream.nextState = new Uint8Array(data.nextState); },
    ...overrides
  };
  const api = runInNewContext([
    implementation("collectStreamItems"), implementation("isNonProductDecoration"), implementation("collectProductTiles"),
    implementation("observeVisibleTotal"), implementation("resetVisibleTotalTracking"), implementation("loadProductsFast"),
    implementation("recordStreamTotalMismatch"),
    implementation("collectionSnapshot"), implementation("fetchWithTimeout"), implementation("decodeGrpcWebResponse"),
    "({ collectStreamItems, observeVisibleTotal, resetVisibleTotalTracking, loadProductsFast, collectionSnapshot, fetchWithTimeout, decodeGrpcWebResponse })"
  ].join("\n"), context);
  return { state, context, api };
}

describe("userscript stream reliability", () => {
  it("only corroborates a browser response with a complete data frame and terminal success trailer", () => {
    const { api } = harness();
    const body = [0, 0, 0, 0, 1, 42];
    const trailer = (status: number) => {
      const payload = new TextEncoder().encode(`grpc-status: ${status}\r\n`);
      return [128, 0, 0, 0, payload.length, ...payload];
    };
    expect(api.decodeGrpcWebResponse(Uint8Array.from([...body, ...trailer(0)]), true)).toEqual(new Uint8Array([42]));
    for (const invalid of [body, [...body, ...trailer(7)], [...trailer(0), ...body], [...body, ...trailer(0).slice(0, -1)]]) {
      expect(() => api.decodeGrpcWebResponse(Uint8Array.from(invalid), true)).toThrow();
    }
  });
  it("does not report three duplicate pages as exhausted", async () => {
    const fetchPage = vi.fn(async () => ({ items: [{ productTile: { productId: "1" } }], nextState: new Uint8Array([2]) }));
    const { api, state } = harness({ fetchNextProductStreamPage: fetchPage });
    await api.loadProductsFast(10);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(state.stream.exhausted).toBe(false);
    expect(api.collectionSnapshot().complete).toBe(false);
  });
  it("does not accept premature stream exhaustion when total is known", async () => {
    const { api } = harness({ fetchNextProductStreamPage: async () => ({ items: [], nextState: new Uint8Array() }) });
    await api.loadProductsFast(10);
    expect(api.collectionSnapshot().complete).toBe(false);
    expect(api.collectionSnapshot().terminationReason).toBe("stream-exhausted");
    expect(api.collectionSnapshot().sourceCountMismatch).toBe(true);
  });
  it("accepts a small initial catalog without requesting another page", async () => {
    const fetchPage = vi.fn();
    const { api, state } = harness({ fetchNextProductStreamPage: fetchPage });
    state.stream.total = 1;
    state.stream.nextState = new Uint8Array();
    await api.loadProductsFast(100);
    expect(fetchPage).not.toHaveBeenCalled();
    expect(api.collectionSnapshot().complete).toBe(true);
    expect(api.collectionSnapshot().terminationReason).toBe("target-reached");
  });
  it("waits for the initial network response when the page only embeds a total", async () => {
    const fetchNextProductStreamPage = vi.fn(async () => ({ items: [], nextState: new Uint8Array() }));
    const wait = vi.fn(async () => {}).mockImplementationOnce(async () => {
      state.stream.nextState = new Uint8Array([1]);
      state.stream.networkInitialized = true;
    });
    const { api, state } = harness({ fetchNextProductStreamPage, sleep: wait });
    state.stream.networkInitialized = false;
    state.stream.nextState = new Uint8Array();
    await api.loadProductsFast(10);
    expect(wait).toHaveBeenCalled();
    expect(fetchNextProductStreamPage).toHaveBeenCalledTimes(1);
    expect(api.collectionSnapshot().terminationReason).toBe("stream-exhausted");
  });
  it("recognizes a decoded single-page stream with a count mismatch", async () => {
    const fetchNextProductStreamPage = vi.fn();
    const { api, state } = harness({ fetchNextProductStreamPage });
    state.stream.nextState = new Uint8Array();
    await api.loadProductsFast(10);
    expect(fetchNextProductStreamPage).not.toHaveBeenCalled();
    expect(api.collectionSnapshot()).toMatchObject({
      terminationReason: "stream-exhausted", sourceCountMismatch: true, complete: false
    });
  });
  it("does not retry rate-limited stream requests", async () => {
    const error = Object.assign(new Error("HTTP 429"), { status: 429 });
    const fetchPage = vi.fn(async () => { throw error; });
    const { api } = harness({ fetchNextProductStreamPage: fetchPage });
    await expect(api.loadProductsFast(10)).rejects.toBe(error);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
  it("keeps the request timeout active during body consumption", async () => {
    const { api } = harness({ fetch: async (_url: string, init: { signal: AbortSignal }) => ({
      status: 200,
      text: () => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("body aborted"))))
    }) });
    await expect(api.fetchWithTimeout("https://example.test", {}, "test", (response: { text: () => Promise<string> }) => response.text())).rejects.toThrow("body aborted");
  });
  it("excludes progress, ad, and recommendation decorations even when they contain a tile", () => {
    const { api, state, context } = harness();
    api.collectStreamItems([
      { type: { $case: "streamProgress", streamProgress: { progressCount: 32, totalCount: 936 } } },
      { type: { $case: "sponsoredContent", sponsoredContent: { productTile: { productId: "ad" } } } },
      { type: { $case: "sponsoredContentLane", sponsoredContentLane: { productTile: { productId: "ad-lane" } } } },
      { type: { $case: "outfitRecommendation", outfitRecommendation: { productTile: { productId: "recommendation" } } } },
      { wrappers: [{ sponsoredContent: { productTile: { productId: "nested-ad" } } }] },
      { productTile: { productId: "2" } }
    ]);
    expect(Array.from(state.products.keys()).sort()).toEqual(["1", "2"]);
    const accounting = vi.mocked(context.recordDiagnostic).mock.calls.find(([event]) => event === "stream_items_accounted")?.[1] as { productTiles: number; nonProductShapes: unknown[] };
    expect(accounting.productTiles).toBe(1);
    expect(accounting.nonProductShapes).toHaveLength(5);
  });
  it("confirms a visible total only across two distinct matching decoded responses", () => {
    const { api, state } = harness();
    const progress = [{ type: { $case: "streamProgress", streamProgress: { progressCount: 32, totalCount: 936 } } }];
    api.observeVisibleTotal(progress, "initial-network");
    expect(api.collectionSnapshot().visibleTotal).toBeUndefined();
    api.observeVisibleTotal(progress, "initial-network");
    expect(api.collectionSnapshot().visibleTotal).toBeUndefined();
    api.observeVisibleTotal(progress, "continuation-1");
    expect(api.collectionSnapshot().visibleTotal).toBe(936);
    expect(api.collectionSnapshot().visibleTotalResponseCount).toBe(2);
    expect(state.stream.total).toBe(10);
  });
  it("never trusts invalid or conflicting visible totals", () => {
    const invalid = harness();
    invalid.api.observeVisibleTotal([{ type: { $case: "streamProgress", streamProgress: { totalCount: 936 } } }], "initial-network");
    invalid.api.observeVisibleTotal([{ type: { $case: "streamProgress", streamProgress: { totalCount: 0 } } }], "continuation-1");
    expect(invalid.api.collectionSnapshot().visibleTotal).toBeUndefined();
    expect(invalid.api.collectionSnapshot().visibleTotalStatus).toBe("invalid");

    const conflicting = harness();
    conflicting.api.observeVisibleTotal([{ type: { $case: "streamProgress", streamProgress: { totalCount: 936 } } }], "initial-network");
    conflicting.api.observeVisibleTotal([{ type: { $case: "streamProgress", streamProgress: { totalCount: 935 } } }], "continuation-1");
    expect(conflicting.api.collectionSnapshot().visibleTotal).toBeUndefined();
    expect(conflicting.api.collectionSnapshot().visibleTotalStatus).toBe("conflict");
  });
  it("clears visible-total confirmation state on reset", () => {
    const { api, state } = harness();
    const progress = [{ type: { $case: "streamProgress", streamProgress: { totalCount: 936 } } }];
    api.observeVisibleTotal(progress, "initial-network");
    api.observeVisibleTotal(progress, "continuation-1");
    expect(api.collectionSnapshot().visibleTotal).toBe(936);
    api.resetVisibleTotalTracking();
    expect(api.collectionSnapshot().visibleTotal).toBeUndefined();
    expect(state.stream.visibleTotalResponseCount).toBe(0);
  });
});
