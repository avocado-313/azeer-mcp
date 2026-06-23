import { describe, expect, it } from "vitest";
import { clampLimit, MAX_LIMIT, normalizeV1, normalizeV2, pageToOffset } from "../src/azeer/pagination.js";

describe("pagination", () => {
  it("clamps limits into range", () => {
    expect(clampLimit(undefined)).toBe(20);
    expect(clampLimit(0)).toBe(20);
    expect(clampLimit(5)).toBe(5);
    expect(clampLimit(9999)).toBe(MAX_LIMIT);
  });

  it("normalizes a v1 envelope and computes has_more", () => {
    const page = normalizeV1({ data: [1, 2], meta: { total: 5, page: 1, limit: 2, total_pages: 3 } }, 1, 2);
    expect(page.items).toEqual([1, 2]);
    expect(page.total).toBe(5);
    expect(page.total_pages).toBe(3);
    expect(page.has_more).toBe(true);
  });

  it("normalizes a v1 last page (no more)", () => {
    const page = normalizeV1({ data: [9], meta: { total: 5, page: 3, limit: 2, total_pages: 3 } }, 3, 2);
    expect(page.has_more).toBe(false);
  });

  it("translates v2 offset semantics into pages", () => {
    const page = normalizeV2({ data: [1, 2], meta: { limit: 2, offset: 2 } }, 2, 2);
    expect(page.page).toBe(2);
    expect(page.limit).toBe(2);
    expect(page.has_more).toBe(true); // full page => assume more
  });

  it("converts page to offset", () => {
    expect(pageToOffset(1, 20)).toBe(0);
    expect(pageToOffset(3, 20)).toBe(40);
    expect(pageToOffset(0, 20)).toBe(0);
  });
});
