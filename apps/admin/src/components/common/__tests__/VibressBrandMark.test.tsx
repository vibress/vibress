/** @vitest-environment node */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { VibressBrandMark } from "../VibressBrandMark";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const pathData = (svg: string) => Array.from(svg.matchAll(/ d="([^"]+)"/g), (match) => match[1]);

describe("Open Press identity", () => {
  it("keeps the admin mark and favicon identical to the two canonical paths", () => {
    const canonical = read("../../../../../../assets/brand/open-press-duotone.svg");
    const adaptive = read("../../../../../../assets/brand/open-press-adaptive.svg");
    const favicon = read("../../../../public/favicon.svg");
    const mark = renderToStaticMarkup(<VibressBrandMark className="size-5" />);
    expect(pathData(canonical)).toHaveLength(2);
    expect(pathData(mark)).toEqual(pathData(canonical));
    expect(favicon).toBe(adaptive);
    expect(pathData(favicon)).toEqual(pathData(canonical));
    expect(mark).toContain('aria-hidden="true"');
    expect(mark).toContain('focusable="false"');
    expect(mark).toContain("size-5");
  });
});
