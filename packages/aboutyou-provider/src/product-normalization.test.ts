import { describe, expect, it } from "vitest";
import { normalizeBrowserProduct, normalizeRawProduct, rawProductFromBrowser } from "./product-normalization";

describe("browser catalog product normalization", () => {
  it("uses the same normalization as the direct stream for storefront tile data", () => {
    const tile = {
      productId: "12345",
      name: "Striukė",
      brand: "Pavyzdys",
      url: "https://www.aboutyou.lt/p/pavyzdys/striuke-12345",
      imageUrls: ["https://cdn.example.test/product.webp"],
      colorOriginal: "tamsiai mėlyna",
      categories: ["Vyrams", "Striukės"],
      sizes: ["M", "L"],
      productTypes: [],
      currentPrice: 7999,
      originalPrice: 12999,
      lplPrice: 8999
    };

    expect(normalizeBrowserProduct(tile)).toEqual(normalizeRawProduct(rawProductFromBrowser(tile)!));
    expect(normalizeBrowserProduct(tile)).toMatchObject({
      externalId: "12345", name: "Striukė", brand: "Pavyzdys",
      productUrl: tile.url, currency: "EUR", currentPrice: 7999
    });
  });

  it("rejects a native tile when required product fields are missing", () => {
    expect(normalizeBrowserProduct({ productId: "12345", currentPrice: null })).toBeNull();
  });
});
