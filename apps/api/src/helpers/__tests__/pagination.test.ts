import { describe, it, expect } from "vitest";
import { parsePaginationParam } from "../pagination";

describe("parsePaginationParam", () => {
  it("returns defaultValue for undefined, null, or empty string", () => {
    expect(parsePaginationParam(undefined, 50, 1, 100)).toBe(50);
    expect(parsePaginationParam(null, 20, 1, 100)).toBe(20);
    expect(parsePaginationParam("", 50, 1, 100)).toBe(50);
    expect(parsePaginationParam("   ", 50, 1, 100)).toBe(50);
  });

  it("returns defaultValue for NaN and non-numeric strings", () => {
    expect(parsePaginationParam("abc", 50, 1, 100)).toBe(50);
    expect(parsePaginationParam("NaN", 20, 1, 100)).toBe(20);
    expect(parsePaginationParam(Number.NaN, 50, 1, 100)).toBe(50);
    expect(parsePaginationParam(Infinity, 0, 0)).toBe(0);
  });

  it("clamps negative and out-of-range integers to [min, max]", () => {
    expect(parsePaginationParam("-1", 50, 1, 100)).toBe(1);
    expect(parsePaginationParam("0", 50, 1, 100)).toBe(1);
    expect(parsePaginationParam("-5", 0, 0)).toBe(0);
    expect(parsePaginationParam("9999", 50, 1, 100)).toBe(100);
    expect(parsePaginationParam(250, 20, 1, 100)).toBe(100);
  });

  it("parses valid integers within bounds", () => {
    expect(parsePaginationParam("25", 50, 1, 100)).toBe(25);
    expect(parsePaginationParam("0", 0, 0)).toBe(0);
    expect(parsePaginationParam("42", 0, 0)).toBe(42);
    expect(parsePaginationParam(" 20 ", 50, 1, 100)).toBe(20);
    expect(parsePaginationParam("+20", 50, 1, 100)).toBe(20);
    expect(parsePaginationParam("020", 50, 1, 100)).toBe(20);
  });

  it("returns defaultValue for partially-numeric strings", () => {
    expect(parsePaginationParam("20oops", 50, 1, 100)).toBe(50);
    expect(parsePaginationParam("20.5", 50, 1, 100)).toBe(50);
    expect(parsePaginationParam("1e3", 50, 1, 100)).toBe(50);
    expect(parsePaginationParam("0x10", 50, 1, 100)).toBe(50);
  });
});
