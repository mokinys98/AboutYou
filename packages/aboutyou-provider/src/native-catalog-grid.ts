import type { BrowserContext, Page, Request, Response } from "playwright";
import { readFileSync } from "node:fs";
import { isAllowedAboutYouUrl, type Product } from "@catalog/shared";
import { normalizeBrowserProduct, type BrowserCatalogProduct } from "./product-normalization";

export const NATIVE_CATALOG_GRID_MAX_PRODUCTS = 1_800;
export const NATIVE_CATALOG_GRID_TIMEOUT_MS = 30_000;
const NATIVE_CATALOG_GRID_MAX_TIMEOUT_MS = 155_000;

const MAX_CAPTURED_MODULES = 60;
const MAX_NATIVE_RESPONSE_BYTES = 5 * 1024 * 1024;
const GRID_STABLE_SAMPLES = 4;
const GRID_SAMPLE_INTERVAL_MS = 300;
const SERVICE_MODULE_PATH = /^\/assets\/service\.grpc(?:\.lazy)?-[^/]+\.js$/;
const STREAM_METHODS = ["GetProductStreamV2", "GetProductStreamPageV2"] as const;
const STREAM_SERVICE_PATH = "aysa_api.services.category_page.v1.stream.CategoryStreamService";

export type NativeProductStreamMethod = typeof STREAM_METHODS[number];

export interface NativeCatalogGridResult {
  /** IDs read from the first visible desktop enhanced-grid group, in DOM order. */
  ids: string[];
  /** Fully normalized products from the same native response chain. */
  products: Product[];
  /** Source total advertised in the first native response, when valid. */
  expectedTotal: number | null;
  /** Canonical requested pathname and query, used to bind the proof to one listing. */
  canonicalPathAndQuery: string;
  /** Number of successful native stream responses in the contiguous chain. */
  nativeResponseCount: number;
  /** Method of the final successful native response that carried no nextState. */
  terminalMethod: NativeProductStreamMethod;
}

export interface NativeCatalogGridOptions {
  /** The collector caps this value at NATIVE_CATALOG_GRID_MAX_PRODUCTS. */
  maxProducts?: number;
  /** Defaults to 30 seconds. The collector caps this value at 155 seconds. */
  timeoutMs?: number;
  /** Receives bounded diagnostics without product IDs, response bodies, or request credentials. */
  onDiagnostic?: (event: NativeCatalogGridDiagnosticEvent) => void;
}

export interface NativeCatalogGridDiagnosticEvent {
  event: string;
  at: string;
  [key: string]: unknown;
}

export class NativeCatalogRateLimitError extends Error {
  override name = "NativeCatalogRateLimitError";

  constructor(readonly status: 403 | 429, readonly retryAfterSeconds: number | null = null) {
    super(`ABOUT YOU native catalog request was rate limited (HTTP ${status}).`);
  }
}

type ObservedNativeResponse = {
  requestOrdinal: number;
  method: NativeProductStreamMethod;
  hasNextState: boolean;
};

type NativeRequestRecord = {
  ordinal: number;
  method: NativeProductStreamMethod;
};

type NativeRateLimit = { status: 403 | 429; retryAfterSeconds: number | null };

type GridSnapshot = {
  ids: string[];
  linkCount: number;
  validLinkCount: number;
  visible: boolean;
};

function canonicalPathAndQuery(value: string): string {
  const parsed = new URL(value);
  const query = new URLSearchParams(parsed.search);
  query.sort();
  const serializedQuery = query.toString();
  return `${parsed.pathname}${serializedQuery ? `?${serializedQuery}` : ""}`;
}

function nativeMethod(request: Request): NativeProductStreamMethod | null {
  if (request.resourceType() !== "xhr" && request.resourceType() !== "fetch") return null;
  try {
    const url = new URL(request.url());
    if (url.hostname !== "tadarida-web.aboutyou.com") return null;
    for (const method of STREAM_METHODS) {
      if (url.pathname.endsWith(`/${STREAM_SERVICE_PATH}/${method}`)) return method;
    }
  } catch { /* malformed or non-HTTP request */ }
  return null;
}

function moduleCandidate(response: Response): string | null {
  if (response.status() < 200 || response.status() >= 300) return null;
  const request = response.request();
  if (request.resourceType() !== "script") return null;
  try {
    const url = new URL(response.url());
    if (url.protocol !== "https:" || url.hostname !== "assets.aboutstatic.com" || !SERVICE_MODULE_PATH.test(url.pathname)) {
      return null;
    }
    return url.href;
  } catch { return null; }
}

function deadlineTimeout(deadline: number, ceiling: number): number {
  return Math.max(0, Math.min(ceiling, deadline - Date.now()));
}

function retryAfterSeconds(response: Response): number | null {
  const value = response.headers()["retry-after"]?.trim();
  if (!value) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return Math.ceil(numeric);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, Math.ceil((timestamp - Date.now()) / 1_000)) : null;
}

async function pageHasChallenge(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const title = document.title || "";
    if (/just a moment|access denied|attention required|checking your browser|verify you are human/i.test(title)) return true;
    return Boolean(document.querySelector(
      '#challenge-form, #cf-challenge-running, iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"]'
    ));
  }).catch(() => true);
}

async function settlesBeforeDeadline(promise: Promise<unknown>, deadline: number): Promise<boolean> {
  const remaining = deadlineTimeout(deadline, NATIVE_CATALOG_GRID_MAX_TIMEOUT_MS);
  if (remaining <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readGridSnapshot(page: Page): Promise<GridSnapshot | null> {
  return page.evaluate(() => {
    const group = document.querySelector<HTMLElement>('[data-testid="enhancedGridMeasure"]');
    if (!group) return null;
    const rect = group.getBoundingClientRect();
    const style = window.getComputedStyle(group);
    const visible = rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    const links = Array.from(group.querySelectorAll<HTMLAnchorElement>('a[href*="/p/"]'));
    const ids: string[] = [];
    const seen = new Set<string>();
    let validLinkCount = 0;
    for (const link of links) {
      let path = "";
      try { path = new URL(link.href).pathname; } catch { /* malformed storefront link */ }
      const match = path.match(/\/p\/.+-(\d+)\/?$/);
      if (!match?.[1]) continue;
      validLinkCount += 1;
      if (!seen.has(match[1])) {
        seen.add(match[1]);
        ids.push(match[1]);
      }
    }
    return {
      ids,
      linkCount: links.length,
      validLinkCount,
      visible,
    };
  }).catch(() => null);
}

function isStableGrid(previous: GridSnapshot | null, current: GridSnapshot): boolean {
  return previous !== null && previous.visible === current.visible &&
    previous.linkCount === current.linkCount &&
    previous.validLinkCount === current.validLinkCount &&
    previous.ids.length === current.ids.length &&
    previous.ids.every((id, index) => id === current.ids[index]);
}

function responseChainIsContiguous(
  requests: NativeRequestRecord[],
  responses: ObservedNativeResponse[],
  failedRequestOrdinals: Set<number>,
): boolean {
  if (requests.length === 0 || requests.length !== responses.length || failedRequestOrdinals.size > 0) return false;
  if (requests[0]?.method !== "GetProductStreamV2") return false;
  if (requests.filter(({ method }) => method === "GetProductStreamV2").length !== 1) return false;
  if (responses.some((response, index) => response.requestOrdinal !== index + 1)) return false;
  if (requests.some(({ ordinal }, index) => ordinal !== index + 1)) return false;

  for (let index = 0; index < responses.length; index += 1) {
    const response = responses[index];
    const request = requests[index];
    if (!response || !request || response.method !== request.method) return false;
    const isFinal = index === responses.length - 1;
    if (!isFinal && !response.hasNextState) return false;
    if (isFinal && response.hasNextState) return false;
    if (index > 0 && request.method !== "GetProductStreamPageV2") return false;
  }
  return true;
}

export function mergeRepeatedProduct(
  previous: BrowserCatalogProduct,
  incoming: BrowserCatalogProduct,
): BrowserCatalogProduct | null {
  if (typeof previous.currentPrice === "number" && Number.isFinite(previous.currentPrice) &&
      typeof incoming.currentPrice === "number" && Number.isFinite(incoming.currentPrice) &&
      previous.currentPrice !== incoming.currentPrice) return null;
  if (previous.url && incoming.url && canonicalProductUrl(previous.url) !== canonicalProductUrl(incoming.url)) return null;

  const nonemptyFields = Object.fromEntries(
    Object.entries(incoming).filter(([, value]) =>
      value !== null && value !== undefined && value !== "" && (!Array.isArray(value) || value.length > 0)
    )
  );
  const merged = { ...previous, ...nonemptyFields };
  if ((previous.imageUrls?.length ?? 0) > 0 || (incoming.imageUrls?.length ?? 0) > 0) {
    merged.imageUrls = Array.from(new Set([...(previous.imageUrls ?? []), ...(incoming.imageUrls ?? [])])).slice(0, 6);
  }
  return merged;
}

function canonicalProductUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    url.searchParams.sort();
    return url.href;
  } catch {
    return value;
  }
}

/**
 * Scrolls a real ABOUT YOU category page and corroborates the rendered grid
 * against the successful native stream response chain. It never issues a
 * product-stream request itself and returns null whenever completeness cannot
 * be proven within the fixed bounds.
 */
export async function collectNativeCatalogGrid(
  context: BrowserContext,
  url: string,
  options: NativeCatalogGridOptions = {},
): Promise<NativeCatalogGridResult | null> {
  const report = (event: string, details: Record<string, unknown> = {}): void => {
    try { options.onDiagnostic?.({ event, at: new Date().toISOString(), ...details }); }
    catch { /* diagnostics never interrupt native collection */ }
  };
  const noProof = (reason: string, details: Record<string, unknown> = {}): null => {
    report("native_grid_inconclusive", { reason, ...details });
    return null;
  };
  if (!isAllowedAboutYouUrl(url)) return noProof("url_not_allowed");

  let expectedPathAndQuery: string;
  try { expectedPathAndQuery = canonicalPathAndQuery(url); }
  catch { return noProof("url_invalid"); }

  const requestedMaxProducts = options.maxProducts ?? NATIVE_CATALOG_GRID_MAX_PRODUCTS;
  const requestedTimeoutMs = options.timeoutMs ?? NATIVE_CATALOG_GRID_TIMEOUT_MS;
  const maxProducts = Number.isFinite(requestedMaxProducts)
    ? Math.min(NATIVE_CATALOG_GRID_MAX_PRODUCTS, Math.max(1, Math.floor(requestedMaxProducts)))
    : NATIVE_CATALOG_GRID_MAX_PRODUCTS;
  const timeoutMs = Number.isFinite(requestedTimeoutMs)
    ? Math.min(NATIVE_CATALOG_GRID_MAX_TIMEOUT_MS, Math.max(1_000, Math.floor(requestedTimeoutMs)))
    : NATIVE_CATALOG_GRID_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const page = await context.newPage();
  const requests: NativeRequestRecord[] = [];
  const responses: ObservedNativeResponse[] = [];
  const nativeProducts = new Map<string, BrowserCatalogProduct>();
  let expectedTotal: number | null = null;
  const pendingRequestOrdinals = new Set<number>();
  const failedRequestOrdinals = new Set<number>();
  const requestOrdinals = new WeakMap<Request, number>();
  const moduleCandidates = new Set<string>();
  const decoderByMethod = new Map<NativeProductStreamMethod, string>();
  let rateLimit: NativeRateLimit | null = null;
  const getRateLimit = (): NativeRateLimit | null => rateLimit;
  let invalidObservation = false;
  let invalidReason: string | null = null;
  let responseWorkPending = 0;
  const invalidateObservation = (reason: string): void => {
    invalidObservation = true;
    invalidReason ??= reason;
  };
  let responsePipeline: Promise<void> = Promise.resolve();

  const observeNativeRequest = (request: Request): void => {
    const method = nativeMethod(request);
    if (!method) return;
    const ordinal = requests.length + 1;
    requests.push({ ordinal, method });
    requestOrdinals.set(request, ordinal);
    pendingRequestOrdinals.add(ordinal);
    report("native_stream_request", { method, ordinal });
    if (method === "GetProductStreamV2" && ordinal !== 1) invalidateObservation("duplicate_initial_request");
  };

  const processNativeResponse = async (response: Response, method: NativeProductStreamMethod): Promise<void> => {
    const request = response.request();
    const ordinal = requestOrdinals.get(request);
    if (!ordinal) {
      invalidateObservation("response_without_observed_request");
      return;
    }
    const status = response.status();
    if (status === 403 || status === 429) {
      rateLimit = { status, retryAfterSeconds: retryAfterSeconds(response) };
      report("native_stream_rate_limited", rateLimit);
      return;
    }
    if (status < 200 || status >= 300) {
      invalidateObservation("native_stream_http_error");
      report("native_stream_response", { method, ordinal, status });
      return;
    }

    const currentResponseOrder = responses.length + 1;
    if (ordinal !== currentResponseOrder || requests[ordinal - 1]?.method !== method) {
      invalidateObservation("native_stream_response_order_mismatch");
      return;
    }

    let body: Buffer;
    try { body = await response.body(); }
    catch { invalidateObservation("native_stream_body_read_failed"); return; }
    if (body.length === 0 || body.length > MAX_NATIVE_RESPONSE_BYTES) {
      invalidateObservation("native_stream_body_size_invalid");
      return;
    }

    const moduleDeadline = Math.min(deadline, Date.now() + 5_000);
    while (moduleCandidates.size === 0 && Date.now() < moduleDeadline && !getRateLimit()) {
      await page.waitForTimeout(50).catch(() => undefined);
    }
    if (moduleCandidates.size === 0) {
      invalidateObservation("decoder_module_missing");
      return;
    }

    let decodedResponse: { hasNextState: boolean; products: BrowserCatalogProduct[]; expectedTotal: number | null } | null = null;
    const bytes = Array.from(body);
    body.fill(0);
    const knownDecoder = decoderByMethod.get(method);
    const candidates = Array.from(moduleCandidates).reverse().filter((url) => url !== knownDecoder);
    if (knownDecoder) candidates.unshift(knownDecoder);
    for (const moduleUrl of candidates) {
      if (Date.now() >= deadline) break;
      try {
        const result = await page.evaluate(async ({ method: responseMethod, responseBytes, candidateUrl }) => {
          const target = window as unknown as {
            __ABOUTYOU_CATALOG_NATIVE_RESPONSE__?: (input: {
              method: "GetProductStreamV2" | "GetProductStreamPageV2";
              bytes: number[];
              moduleUrl: string;
            }) => Promise<{ hasNextState: boolean; products: BrowserCatalogProduct[]; expectedTotal: number | null }>;
          };
          const handler = target.__ABOUTYOU_CATALOG_NATIVE_RESPONSE__;
          if (typeof handler !== "function") throw new Error("native_response_observer_missing");
          return await handler({ method: responseMethod, bytes: responseBytes, moduleUrl: candidateUrl });
        }, { method, responseBytes: bytes, candidateUrl: moduleUrl });
        if (typeof result?.hasNextState === "boolean" && Array.isArray(result.products) &&
            (result.expectedTotal === null || Number.isSafeInteger(result.expectedTotal))) {
          decodedResponse = result;
          decoderByMethod.set(method, moduleUrl);
          break;
        }
      } catch { /* another captured service bundle may own the decoder */ }
    }
    bytes.fill(0);
    if (decodedResponse === null) {
      invalidateObservation("native_response_decode_failed");
      return;
    }
    if (ordinal === 1) expectedTotal = decodedResponse.expectedTotal;
    for (const product of decodedResponse.products) {
      if (!product.productId) {
        invalidateObservation("native_product_id_missing");
        return;
      }
      const id = String(product.productId);
      const previous = nativeProducts.get(id);
      const merged = previous ? mergeRepeatedProduct(previous, product) : product;
      if (!merged) {
        invalidateObservation("native_product_duplicate_conflict");
        return;
      }
      nativeProducts.set(id, merged);
    }
    if (nativeProducts.size > maxProducts) {
      invalidateObservation("native_product_cap_reached");
      return;
    }
    responses.push({
      requestOrdinal: ordinal, method, hasNextState: decodedResponse.hasNextState
    });
    report("native_stream_response_decoded", {
      method, ordinal, hasNextState: decodedResponse.hasNextState,
      productCount: decodedResponse.products.length, nativeResponseCount: responses.length
    });
  };

  const onRequest = (request: Request): void => observeNativeRequest(request);
  const onResponse = (response: Response): void => {
    const candidate = moduleCandidate(response);
    if (candidate) {
      moduleCandidates.add(candidate);
      report("decoder_module_captured", { moduleCount: moduleCandidates.size });
      while (moduleCandidates.size > MAX_CAPTURED_MODULES) {
        const first = moduleCandidates.values().next().value as string | undefined;
        if (!first) break;
        moduleCandidates.delete(first);
      }
    }

    const request = response.request();
    const method = nativeMethod(request);
    const status = response.status();
    if (status === 403 || status === 429) {
      let isCurrentListingNavigation = false;
      try {
        isCurrentListingNavigation = request.isNavigationRequest() && response.frame() === page.mainFrame() &&
          isAllowedAboutYouUrl(response.url()) && canonicalPathAndQuery(response.url()) === expectedPathAndQuery;
      } catch { /* a detached or non-navigation response cannot prove the listing was limited */ }
      if (method || isCurrentListingNavigation) {
        rateLimit = { status, retryAfterSeconds: retryAfterSeconds(response) };
        report("native_or_listing_rate_limited", { status, retryAfterSeconds: rateLimit.retryAfterSeconds });
      }
    }
    if (!method) return;
    pendingRequestOrdinals.delete(requestOrdinals.get(request) ?? -1);
    responseWorkPending += 1;
    responsePipeline = responsePipeline.then(() => processNativeResponse(response, method)).catch(() => {
      invalidateObservation("native_response_processing_failed");
    }).finally(() => {
      responseWorkPending = Math.max(0, responseWorkPending - 1);
    });
  };
  const onRequestFailed = (request: Request): void => {
    const ordinal = requestOrdinals.get(request);
    if (!ordinal) return;
    pendingRequestOrdinals.delete(ordinal);
    failedRequestOrdinals.add(ordinal);
    invalidateObservation("native_stream_request_failed");
    report("native_stream_request_failed", { ordinal });
  };

  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const userscript = readFileSync(new URL("../../../aboutyou-price-sort.user.js", import.meta.url), "utf8");
    await page.addInitScript({ content: `
      window.__ABOUTYOU_CATALOG_AUTOMATION__ = true;
      window.__ABOUTYOU_CATALOG_NATIVE_OBSERVER__ = true;
      ${userscript}
    ` });
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfailed", onRequestFailed);

    let navigation: Response | null;
    try {
      navigation = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: deadlineTimeout(deadline, timeoutMs),
      });
    } catch { return noProof("navigation_failed"); }
    const navigationStatus = navigation?.status() ?? 0;
    if (navigationStatus === 403 || navigationStatus === 429) {
      const retrySeconds = navigation ? retryAfterSeconds(navigation) : null;
      report("listing_rate_limited", { status: navigationStatus, retryAfterSeconds: retrySeconds });
      throw new NativeCatalogRateLimitError(navigationStatus, retrySeconds);
    }
    if (navigationStatus >= 400) return noProof("navigation_http_error", { status: navigationStatus });
    if (canonicalPathAndQuery(page.url()) !== expectedPathAndQuery) return noProof("listing_path_changed");
    report("listing_navigation_completed", { status: navigationStatus });

    let previousSnapshot: GridSnapshot | null = null;
    let stableSamples = 0;
    let finalSnapshot: GridSnapshot | null = null;
    while (Date.now() < deadline) {
      const currentRateLimit = getRateLimit();
      if (currentRateLimit) throw new NativeCatalogRateLimitError(currentRateLimit.status, currentRateLimit.retryAfterSeconds);
      if (invalidObservation) return noProof(invalidReason ?? "invalid_native_observation", {
        requestCount: requests.length, responseCount: responses.length
      });
      if (canonicalPathAndQuery(page.url()) !== expectedPathAndQuery) return noProof("listing_path_changed_during_scroll");
      if (await pageHasChallenge(page)) return noProof("challenge_detected");

      const snapshot = await readGridSnapshot(page);
      if (!snapshot) {
        stableSamples = 0;
        await page.waitForTimeout(Math.min(200, deadlineTimeout(deadline, 200))).catch(() => undefined);
        continue;
      }
      if (!snapshot.visible || snapshot.linkCount === 0) {
        stableSamples = 0;
        await page.waitForTimeout(Math.min(200, deadlineTimeout(deadline, 200))).catch(() => undefined);
        continue;
      }
      if (snapshot.validLinkCount !== snapshot.linkCount) return noProof("visible_grid_contains_unparseable_product_links", {
        linkCount: snapshot.linkCount, validLinkCount: snapshot.validLinkCount
      });
      if (snapshot.ids.length > maxProducts) return noProof("product_cap_reached", { productCount: snapshot.ids.length, maxProducts });

      if (isStableGrid(previousSnapshot, snapshot) && pendingRequestOrdinals.size === 0 && responseWorkPending === 0) stableSamples += 1;
      else stableSamples = 0;
      previousSnapshot = snapshot;
      finalSnapshot = snapshot;

      const chainTerminal = responses.length > 0 && responses[responses.length - 1]?.hasNextState === false;
      if (chainTerminal && stableSamples >= GRID_STABLE_SAMPLES && responseWorkPending === 0 && pendingRequestOrdinals.size === 0) {
        break;
      }

      if (!chainTerminal && pendingRequestOrdinals.size === 0 && responseWorkPending === 0) {
        // Continue from the main grid's last loaded item so footer and
        // recommendation content do not consume the pagination budget.
        await page.evaluate(() => {
          const products = document.querySelector('[data-testid="enhancedGridMeasure"]')?.querySelectorAll('a[href*="/p/"]');
          products?.[products.length - 1]?.scrollIntoView({ block: "end", behavior: "instant" });
        }).catch(() => undefined);
        await page.mouse.wheel(0, 750).catch(() => undefined);
      }
      await page.waitForTimeout(Math.min(GRID_SAMPLE_INTERVAL_MS, deadlineTimeout(deadline, GRID_SAMPLE_INTERVAL_MS))).catch(() => undefined);
    }

    if (responseWorkPending > 0 && !await settlesBeforeDeadline(responsePipeline, deadline)) return noProof("response_processing_timed_out", {
      requestCount: requests.length, responseCount: responses.length
    });
    const finalRateLimit = getRateLimit();
    if (finalRateLimit) throw new NativeCatalogRateLimitError(finalRateLimit.status, finalRateLimit.retryAfterSeconds);
    if (invalidObservation) return noProof(invalidReason ?? "invalid_native_observation", {
      requestCount: requests.length, responseCount: responses.length
    });
    if (!finalSnapshot) return noProof("grid_not_ready");
    if (Date.now() >= deadline) return noProof("probe_timed_out", {
      requestCount: requests.length, responseCount: responses.length, gridProductCount: finalSnapshot.ids.length
    });
    if (canonicalPathAndQuery(page.url()) !== expectedPathAndQuery) return noProof("listing_path_changed_before_completion");
    if (await pageHasChallenge(page)) return noProof("challenge_detected_before_completion");
    const finalCheck = await readGridSnapshot(page);
    if (!finalCheck) return noProof("final_grid_missing");
    if (finalCheck.ids.length > maxProducts) return noProof("product_cap_reached", { productCount: finalCheck.ids.length, maxProducts });
    if (!isStableGrid(finalSnapshot, finalCheck)) return noProof("grid_changed_during_final_check");
    if (!responseChainIsContiguous(requests, responses, failedRequestOrdinals)) return noProof("native_response_chain_incomplete", {
      requestCount: requests.length, responseCount: responses.length,
      failedRequestCount: failedRequestOrdinals.size,
      terminalHasNextState: responses[responses.length - 1]?.hasNextState ?? null
    });
    if (pendingRequestOrdinals.size !== 0) return noProof("native_requests_still_pending", { pendingRequestCount: pendingRequestOrdinals.size });
    if (finalCheck.linkCount !== finalCheck.validLinkCount || !finalCheck.visible) return noProof("final_grid_invalid", {
      linkCount: finalCheck.linkCount, validLinkCount: finalCheck.validLinkCount, visible: finalCheck.visible
    });
    const nativeIds = new Set(nativeProducts.keys());
    const gridIds = new Set(finalCheck.ids);
    if (nativeIds.size !== gridIds.size || [...nativeIds].some((id) => !gridIds.has(id))) {
      return noProof("native_products_do_not_match_stable_grid", {
        nativeProductCount: nativeIds.size, gridProductCount: gridIds.size
      });
    }
    const products = [...nativeProducts.values()].map(normalizeBrowserProduct)
      .filter((product): product is Product => product !== null);
    if (products.length !== nativeIds.size) {
      return noProof("native_product_normalization_incomplete", {
        nativeProductCount: nativeIds.size, normalizedProductCount: products.length
      });
    }

    const result = {
      ids: finalCheck.ids,
      products,
      expectedTotal,
      canonicalPathAndQuery: expectedPathAndQuery,
      nativeResponseCount: responses.length,
      terminalMethod: responses[responses.length - 1]!.method,
    };
    report("native_grid_proof_completed", { productCount: result.ids.length, nativeResponseCount: result.nativeResponseCount, terminalMethod: result.terminalMethod });
    return result;
  } finally {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
    await page.close().catch(() => undefined);
  }
}
