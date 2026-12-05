import { classifySyncError, formatSyncError, normalizeSyncError } from "./sync-errors";

export type CatalogBatchItem = { externalId?: string };
export type CatalogBatchFailureEvent = {
  batchSize: number;
  payloadBytes: number;
  attempt: number;
  durationMs: number;
  firstExternalId: string | null;
  lastExternalId: string | null;
  error: ReturnType<typeof normalizeSyncError>;
};

export type CatalogBatchRejected = {
  externalId: string | null;
  error: ReturnType<typeof normalizeSyncError>;
};

type Options<T extends CatalogBatchItem> = {
  items: T[];
  save: (items: T[]) => Promise<number>;
  onFailure?: (event: CatalogBatchFailureEvent) => void;
  maxRetryAttempts?: number;
  splitStatementTimeouts?: boolean;
  minimumSplitSize?: number;
  sleep?: (ms: number) => Promise<void>;
};

export type CatalogBatchResult = {
  saved: number;
  rejected: CatalogBatchRejected[];
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function splitCatalogBatch<T>(items: T[]): [T[], T[]] {
  const midpoint = Math.ceil(items.length / 2);
  return [items.slice(0, midpoint), items.slice(midpoint)];
}

function payloadBytes(items: unknown[]): number {
  return new TextEncoder().encode(JSON.stringify(items)).byteLength;
}

export async function saveCatalogBatchResilient<T extends CatalogBatchItem>(options: Options<T>): Promise<CatalogBatchResult> {
  const maxRetryAttempts = options.maxRetryAttempts ?? 3;
  const minimumSplitSize = options.minimumSplitSize ?? 25;
  const sleep = options.sleep ?? defaultSleep;

  async function save(items: T[]): Promise<CatalogBatchResult> {
    let attempt = 0;
    while (true) {
      attempt += 1;
      const startedAt = Date.now();
      try {
        return { saved: await options.save(items), rejected: [] };
      } catch (error) {
        const normalized = normalizeSyncError(error);
        options.onFailure?.({
          batchSize: items.length,
          payloadBytes: payloadBytes(items),
          attempt,
          durationMs: Date.now() - startedAt,
          firstExternalId: items[0]?.externalId ?? null,
          lastExternalId: items.at(-1)?.externalId ?? null,
          error: normalized
        });
        const category = classifySyncError(error);
        if (category === "deterministic" && items.length > 1) {
          const [leftItems, rightItems] = splitCatalogBatch(items);
          const left = await save(leftItems);
          const right = await save(rightItems);
          return { saved: left.saved + right.saved, rejected: [...left.rejected, ...right.rejected] };
        }
        const allowedAttempts = category === "retryable" ? maxRetryAttempts : category === "unknown" ? 2 : 1;
        if (attempt < allowedAttempts) {
          await sleep(attempt === 1 ? 1_000 : 3_000);
          continue;
        }
        if (options.splitStatementTimeouts && normalized.code === "57014" && items.length > minimumSplitSize) {
          const [leftItems, rightItems] = splitCatalogBatch(items);
          const left = await save(leftItems);
          const right = await save(rightItems);
          return { saved: left.saved + right.saved, rejected: [...left.rejected, ...right.rejected] };
        }
        if (category === "deterministic" && items.length === 1) {
          return {
            saved: 0,
            rejected: [{ externalId: items[0]?.externalId ?? null, error: normalizeSyncError(error) }]
          };
        }
        throw new Error(formatSyncError(error));
      }
    }
  }

  return save(options.items);
}
