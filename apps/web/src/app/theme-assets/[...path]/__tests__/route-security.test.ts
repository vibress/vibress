import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { themeAssetResponseHeaders } from "../../../../lib/theme-asset-headers";
import { GET } from "../route";

describe("theme asset security headers", () => {
  it("forces SVG downloads with restrictive sandbox CSP and nosniff", () => {
    const headers = themeAssetResponseHeaders(
      "image/svg+xml",
      "public, max-age=3600",
    );
    expect(headers["Content-Type"]).toBe("image/svg+xml");
    expect(headers["Content-Disposition"]).toBe("attachment");
    expect(headers["Content-Security-Policy"]).toBe("sandbox; default-src 'none'");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("keeps normal raster images usable without a download disposition", () => {
    const headers = themeAssetResponseHeaders(
      "image/png",
      "public, max-age=3600",
    );
    expect(headers["Content-Disposition"]).toBeUndefined();
    expect(headers["Content-Security-Policy"]).toBeUndefined();
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("does not cache private or untrusted responses accidentally", () => {
    const cacheControl = "private, no-store";
    const headers = themeAssetResponseHeaders("image/svg+xml", cacheControl);
    expect(headers["Cache-Control"]).toBe(cacheControl);
  });
});

describe("canonical built-in theme asset delivery", () => {
  const webRoot = path.resolve(__dirname, "../../../../..");
  const sharedCards = fs.readFileSync(
    path.join(webRoot, "src/themes/shared/studio-cards.css"),
    "utf-8",
  );

  it.each([
    ["vibress-default/1.0.0/casper.css", "src/themes/default/casper.css"],
    ["vibress-default/1.0.0/default.css", "src/themes/default/casper.css"],
    ["vibress-minimal/1.0.0/source.css", "src/themes/minimal/source.css"],
    ["vibress-minimal/1.0.0/minimal.css", "src/themes/minimal/source.css"],
    ["vibress-molten/1.0.0/screen.css", "src/themes/molten/screen.css"],
    ["vibress-molten/1.0.0/molten.css", "src/themes/molten/screen.css"],
  ])("serves /theme-assets/%s directly from canonical %s", async (assetUrlPath, canonicalRel) => {
    const request = new NextRequest(`http://localhost:7778/theme-assets/${assetUrlPath}`);
    const response = await GET(request, {
      params: Promise.resolve({ path: assetUrlPath.split("/") }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const body = await response.text();
    const canonical = fs.readFileSync(path.join(webRoot, canonicalRel), "utf-8");
    expect(body).toBe(`${canonical}\n\n${sharedCards}`);
  });

  it("serves /theme-assets/vibress-molten/1.0.0/main.min.js from canonical source", async () => {
    const request = new NextRequest("http://localhost:7778/theme-assets/vibress-molten/1.0.0/main.min.js");
    const response = await GET(request, {
      params: Promise.resolve({ path: ["vibress-molten", "1.0.0", "main.min.js"] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
    const body = await response.text();
    const canonical = fs.readFileSync(path.join(webRoot, "src/themes/molten/main.min.js"), "utf-8");
    expect(body).toBe(canonical);
  });

  it("serves /theme-assets/shared/studio-cards.css from canonical source", async () => {
    const request = new NextRequest("http://localhost:7778/theme-assets/shared/studio-cards.css");
    const response = await GET(request, {
      params: Promise.resolve({ path: ["shared", "studio-cards.css"] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
    expect(await response.text()).toBe(sharedCards);
  });
});
