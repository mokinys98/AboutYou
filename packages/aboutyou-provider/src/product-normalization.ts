import { ProductSchema, normalizeColor, normalizeColorShade, type Product } from "@catalog/shared";

export type BrowserCatalogProduct = {
  productId?: string | number;
  name?: string;
  brand?: string;
  url?: string;
  imageUrls?: string[];
  colorOriginal?: string | null;
  categories?: string[];
  sizes?: string[];
  otherSizes?: string[];
  materials?: string[];
  patterns?: string[];
  features?: string[];
  styles?: string[];
  productTypes?: string[];
  currentPrice?: number | null;
  originalPrice?: number | null;
  lplPrice?: number | null;
};

export type RawProduct = {
  externalId: string;
  name: string;
  brand: string;
  productUrl: string;
  imageUrls: string[];
  colorOriginal: string | null;
  categories: string[];
  sizes?: string[];
  otherSizes?: string[];
  materials?: string[];
  patterns?: string[];
  features?: string[];
  styles?: string[];
  productTypes?: string[];
  isPremium?: boolean;
  currentPrice: number | null;
  originalPrice: number | null;
  sourceLpl30: number | null;
};

export function normalizeRawProduct(raw: RawProduct): Product | null {
  const parsed = ProductSchema.safeParse({
    ...raw,
    colorFamily: normalizeColor(raw.colorOriginal),
    colorShade: normalizeColorShade(raw.colorOriginal),
    currency: "EUR"
  });
  return parsed.success ? parsed.data : null;
}

export function normalizeBrowserProduct(item: BrowserCatalogProduct): Product | null {
  const raw = rawProductFromBrowser(item);
  return raw ? normalizeRawProduct(raw) : null;
}

export function rawProductFromBrowser(item: BrowserCatalogProduct): RawProduct | null {
  if (!item.productId || !item.url || item.currentPrice === null || item.currentPrice === undefined) return null;
  return {
    externalId: String(item.productId),
    name: item.name || `Produktas ${item.productId}`,
    brand: item.brand || "",
    productUrl: item.url,
    imageUrls: item.imageUrls ?? [],
    colorOriginal: item.colorOriginal ?? null,
    categories: item.categories ?? [],
    sizes: item.sizes ?? [],
    otherSizes: item.otherSizes ?? [],
    materials: item.materials ?? [],
    patterns: item.patterns ?? [],
    features: item.features ?? [],
    styles: item.styles ?? [],
    productTypes: item.productTypes?.length ? item.productTypes : productTypeFromName(item.name ?? ""),
    currentPrice: item.currentPrice,
    originalPrice: item.originalPrice ?? null,
    sourceLpl30: item.lplPrice ?? null
  };
}

export function productTypeFromName(name: string): string[] {
  const value = name.replace(/\s+[\u201e\u201c'"].*$/, "").trim();
  return value && value.length <= 80 ? [value] : [];
}
