import { describe, expect, it } from "vitest";
import { mergeRepeatedProduct } from "./native-catalog-grid";

describe("repeated native catalog products", () => {
  it("merges identical repeats and keeps useful fields when a later tile omits them", () => {
    expect(mergeRepeatedProduct({
      productId: "123", name: "Striukė", url: "https://www.aboutyou.lt/p/a-123",
      currentPrice: 7999, categories: ["Vyrams", "Paltai"], imageUrls: ["https://cdn.example.test/a.webp"]
    }, {
      productId: "123", name: "", url: "https://www.aboutyou.lt/p/a-123",
      currentPrice: null, categories: [], imageUrls: ["https://cdn.example.test/b.webp"]
    })).toMatchObject({
      productId: "123", name: "Striukė", url: "https://www.aboutyou.lt/p/a-123",
      currentPrice: 7999, categories: ["Vyrams", "Paltai"],
      imageUrls: ["https://cdn.example.test/a.webp", "https://cdn.example.test/b.webp"]
    });
  });

  it("rejects repeated IDs with conflicting prices or product URLs", () => {
    const first = { productId: "123", url: "https://www.aboutyou.lt/p/a-123", currentPrice: 7999 };
    expect(mergeRepeatedProduct(first, { ...first, currentPrice: 6999 })).toBeNull();
    expect(mergeRepeatedProduct(first, { ...first, url: "https://www.aboutyou.lt/p/b-123" })).toBeNull();
  });
});
