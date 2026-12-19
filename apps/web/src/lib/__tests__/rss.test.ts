import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../content-api-client", () => ({
  ContentApiClient: {
    getPosts: vi.fn().mockResolvedValue({
      posts: [
        {
          id: "post-1",
          title: "First Post & More",
          slug: "first-post",
          excerpt: "Excerpt with <tags> & symbols",
          publishedAt: "2026-08-15T12:00:00.000Z",
        },
      ],
      total: 1,
    }),
  },
}));

vi.mock("../site-settings", async () => {
  const actual = await vi.importActual<typeof import("../site-settings")>("../site-settings");
  return {
    ...actual,
    getThemeSiteSettings: vi.fn().mockImplementation(async () => ({
      publicationId: "test-pub-id",
      title: process.env.SITE_NAME || "Vibress",
      description: process.env.SITE_DESCRIPTION || "Publishing Platform",
      url: process.env.SITE_URL || "https://vibress.example.com",
      locale: "en",
      primaryLocale: "en",
      enabledLocales: ["en"],
    })),
  };
});

import { generateRssFeed } from "../rss";

describe("RSS Feed Generator", () => {
  beforeEach(() => {
    process.env.SITE_URL = "https://vibress.example.com";
    process.env.SITE_NAME = "Vibress Publication";
    process.env.SITE_DESCRIPTION = "Cutting-edge journalism";
  });

  it("generates compliant XML feed with escaped special characters", async () => {
    const res = await generateRssFeed();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");

    const xml = await res.text();
    expect(xml).toContain("<title>First Post &amp; More</title>");
    expect(xml).toContain("<link>https://vibress.example.com/posts/first-post</link>");
    expect(xml).toContain("<description>Excerpt with &lt;tags&gt; &amp; symbols</description>");
    expect(xml).toContain("<title>Vibress Publication</title>");
  });

  it("uses authoritative publication site.url instead of localhost:7777 when web SITE_URL env is unset", async () => {
    const prevSiteUrl = process.env.SITE_URL;
    delete process.env.SITE_URL;
    try {
      const { getThemeSiteSettings } = await import("../site-settings");
      vi.mocked(getThemeSiteSettings).mockResolvedValueOnce({
        publicationId: "test-pub-id",
        title: "Dogfood Blog",
        description: "Live test",
        url: "http://localhost:8899",
        locale: "en",
        primaryLocale: "en",
        enabledLocales: ["en"],
      });

      const res = await generateRssFeed(new Request("http://localhost:8899/rss.xml"));
      expect(res.status).toBe(200);
      const xml = await res.text();
      expect(xml).toContain("<link>http://localhost:8899</link>");
      expect(xml).toContain('<atom:link href="http://localhost:8899/rss.xml"');
      expect(xml).toContain("<link>http://localhost:8899/posts/first-post</link>");
      expect(xml).not.toContain("localhost:7777");
    } finally {
      process.env.SITE_URL = prevSiteUrl;
    }
  });
});
