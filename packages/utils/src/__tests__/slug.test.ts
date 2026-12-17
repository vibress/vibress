import { describe, it, expect } from "vitest";
import { slugify, isReservedSlug, generateUniqueSlug } from "../slug";

describe("Slug Primitives", () => {
  it("slugifies titles with special characters and accents", () => {
    expect(slugify("Hello World!")).toBe("hello-world");
    expect(slugify("  Crème Brûlée & Café  ")).toBe("creme-brulee-cafe");
    expect(slugify("---Multiple---Hyphens---")).toBe("multiple-hyphens");
  });

  it("detects reserved system slugs", () => {
    expect(isReservedSlug("admin")).toBe(true);
    expect(isReservedSlug("API")).toBe(true);
    expect(isReservedSlug("normal-post-slug")).toBe(false);
  });

  it("preserves Arabic and other Unicode letters and numbers in slugs", async () => {
    expect(slugify("مقال تجريبي باللغة العربية")).toBe("مقال-تجريبي-باللغة-العربية");
    expect(slugify("أهلاً بالعالم! 2026")).toBe("أهلا-بالعالم-2026");
    expect(slugify("Mixed العربية & English 123")).toBe("mixed-العربية-english-123");
    expect(slugify("日本語のタイトル")).toBe("日本語のタイトル");
    expect(slugify("Привет мир")).toBe("привет-мир");
    expect(slugify("hello/world?foo=bar#baz")).toBe("helloworldfoobarbaz");

    const arabicSlug = await generateUniqueSlug(
      "مقال تجريبي باللغة العربية",
      async () => false,
    );
    expect(arabicSlug).toBe("مقال-تجريبي-باللغة-العربية");
  });

  it("falls back to untitled only when input has no letters or digits", async () => {
    expect(slugify("!!! @@@ ###")).toBe("");
    expect(slugify("   ---   ")).toBe("");

    const fallback = await generateUniqueSlug("!!! @@@ ###", async () => false);
    expect(fallback).toBe("untitled");
  });

  it("handles slug collisions and reserved slugs cleanly", async () => {
    const existing = new Set(["hello-world", "hello-world-2"]);

    const unique1 = await generateUniqueSlug("hello-world", async (s) =>
      existing.has(s),
    );
    expect(unique1).toBe("hello-world-3");

    const uniqueReserved = await generateUniqueSlug("admin", async (s) =>
      existing.has(s),
    );
    expect(uniqueReserved).toBe("admin-1");
  });
});
