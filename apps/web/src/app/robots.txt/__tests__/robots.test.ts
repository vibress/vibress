import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockGetThemeSiteSettings } = vi.hoisted(() => ({
  mockGetThemeSiteSettings: vi.fn(),
}));

vi.mock("../../../lib/site-settings", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/site-settings")>(
    "../../../lib/site-settings",
  );
  return {
    ...actual,
    getThemeSiteSettings: () => mockGetThemeSiteSettings(),
  };
});

import { GET } from "../route";

describe("robots.txt Route — SITE_URL Resolution", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SITE_URL;
    delete process.env.NEXT_PUBLIC_SITE_URL;
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("uses authoritative publication site.url from API instead of hardcoded localhost:7777", async () => {
    mockGetThemeSiteSettings.mockResolvedValue({
      publicationId: "pub-1",
      url: "http://localhost:8899",
    });

    const res = await GET(new Request("http://127.0.0.1:7778/robots.txt"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    const body = await res.text();
    expect(body).toContain("Sitemap: http://localhost:8899/sitemap.xml");
    expect(body).not.toContain("localhost:7777");
  });

  it("falls back to forwarded request host with Cache-Control: no-store when publication metadata is unavailable and SITE_URL is unset", async () => {
    mockGetThemeSiteSettings.mockResolvedValue({
      publicationId: undefined,
      url: "http://localhost:7777",
    });

    const req = new Request("http://127.0.0.1:7778/robots.txt", {
      headers: {
        "x-forwarded-host": "localhost:8899",
        "x-forwarded-proto": "http",
      },
    });

    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.text();
    expect(body).toContain("Sitemap: http://localhost:8899/sitemap.xml");
    expect(body).not.toContain("localhost:7777");
  });

  it("sets Cache-Control: no-store on degraded fallback when getThemeSiteSettings throws and SITE_URL is unset", async () => {
    mockGetThemeSiteSettings.mockRejectedValue(new Error("API unavailable"));

    const req = new Request("http://127.0.0.1:7778/robots.txt", {
      headers: {
        "x-forwarded-host": "localhost:8899",
        "x-forwarded-proto": "http",
      },
    });

    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.text();
    expect(body).toContain("Sitemap: http://localhost:8899/sitemap.xml");
  });
});
