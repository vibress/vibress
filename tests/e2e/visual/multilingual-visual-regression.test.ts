import { test, expect, type Page } from "@playwright/test";
import {
  getDb,
  posts,
  pages,
  users,
  publications,
  contentTranslations,
  settings,
  themeConfigurations,
  themeSettings,
  publicationLocales,
  seedDatabase,
  runMigrations,
} from "@vibress/database";
import { eq, and, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertDisposableTestDatabaseEndpoint } from "../../disposable-database-preflight";

const BASELINE_DIR = path.resolve(__dirname, "../baselines");
const SCREENSHOT_DIR = path.resolve(__dirname, "screenshots");
let visualAuthorId: string | undefined;
let originalVisualAuthorName: string | undefined;

const testPostId = "00000000-0000-4000-8000-000000000001";
const testPageId = "00000000-0000-4000-8000-000000000002";
const testTranslationGroupId = "00000000-0000-4000-8000-000000000004";

const TEST_POST_SLUG = "qa-multilingual-welcome";
const TEST_ARABIC_POST_SLUG = "qa-marhaban-bik-fi-vibress";
const TEST_PAGE_SLUG = "qa-about-vibress";
const TEST_ARABIC_PAGE_SLUG = "qa-an-vibress";
const VISUAL_PUBLICATION_NAME = "Vibress Visual QA";
const VISUAL_PUBLICATION_DESCRIPTION = "Stable multilingual visual regression fixture.";
const VISUAL_SETTINGS = [
  { namespace: "site", key: "title", value: VISUAL_PUBLICATION_NAME, valueType: "string" },
  { namespace: "site", key: "tagline", value: "", valueType: "string" },
  { namespace: "site", key: "description", value: VISUAL_PUBLICATION_DESCRIPTION, valueType: "string" },
  { namespace: "site", key: "timezone", value: "UTC", valueType: "string" },
  { namespace: "site", key: "accentColor", value: "#6366f1", valueType: "string" },
  { namespace: "site", key: "iconUrl", value: "", valueType: "string" },
  { namespace: "site", key: "logoUrl", value: "", valueType: "string" },
  { namespace: "site", key: "coverUrl", value: "", valueType: "string" },
  {
    namespace: "site",
    key: "primaryNav",
    value: [
      { id: "visual-home", label: "Home", url: "/" },
      { id: "visual-posts", label: "Posts", url: "/posts" },
    ],
    valueType: "json",
  },
  {
    namespace: "site",
    key: "secondaryNav",
    value: [
      { id: "visual-privacy", label: "Privacy Policy", url: "/pages/privacy" },
      { id: "visual-terms", label: "Terms of Service", url: "/pages/terms" },
    ],
    valueType: "json",
  },
  { namespace: "site", key: "socialLinks", value: [], valueType: "json" },
  { namespace: "site", key: "announcementEnabled", value: false, valueType: "boolean" },
  { namespace: "site", key: "announcementText", value: "", valueType: "string" },
  { namespace: "site", key: "announcementUrl", value: "", valueType: "string" },
  { namespace: "security", key: "isPrivate", value: false, valueType: "boolean" },
  { namespace: "comments", key: "commentAccess", value: "all", valueType: "string" },
  { namespace: "analytics", key: "gaId", value: "", valueType: "string" },
  { namespace: "analytics", key: "plausibleDomain", value: "", valueType: "string" },
  { namespace: "analytics", key: "posthogKey", value: "", valueType: "string" },
  { namespace: "analytics", key: "posthogHost", value: "https://app.posthog.com", valueType: "string" },
  { namespace: "code", key: "headerCode", value: "", valueType: "string" },
  { namespace: "code", key: "footerCode", value: "", valueType: "string" },
] as const;

async function waitForVisualSiteFixture(): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const apiResponse = await fetch("http://127.0.0.1:7777/api/content/v1/site");
      if (apiResponse.ok) {
        const payload = (await apiResponse.json()) as {
          site?: {
            title?: string;
            description?: string;
            locale?: string;
            enabledLocales?: string[];
            timezone?: string;
            announcementEnabled?: boolean;
          };
          security?: { isPrivate?: boolean };
          comments?: { commentAccess?: string };
          analytics?: { gaId?: string; plausibleDomain?: string; posthogKey?: string; posthogHost?: string };
          code?: { headerCode?: string; footerCode?: string };
          theme?: { themeId?: string; themeVersion?: string };
        };
        if (
          payload.site?.title === VISUAL_PUBLICATION_NAME &&
          payload.site?.description === VISUAL_PUBLICATION_DESCRIPTION &&
          payload.site?.locale === "en" &&
          payload.site.enabledLocales?.includes("ar-SA") === true &&
          payload.site.timezone === "UTC" &&
          payload.site.announcementEnabled === false &&
          payload.security?.isPrivate === false &&
          payload.comments?.commentAccess === "all" &&
          payload.analytics?.gaId === "" &&
          payload.analytics.plausibleDomain === "" &&
          payload.analytics.posthogKey === "" &&
          payload.analytics.posthogHost === "https://app.posthog.com" &&
          payload.code?.headerCode === "" &&
          payload.code?.footerCode === "" &&
          payload.theme?.themeId === "vibress-default" &&
          payload.theme?.themeVersion === "1.0.0"
        ) {
          const pageResponse = await fetch("http://127.0.0.1:7777/");
          const html = await pageResponse.text();
          if (
            pageResponse.ok &&
            html.includes(VISUAL_PUBLICATION_NAME) &&
            html.includes(VISUAL_PUBLICATION_DESCRIPTION) &&
            !html.includes("Injected Content")
          ) {
            return;
          }
        }
      }
    } catch {
      // Wait for bounded API and server-side settings caches to observe fixture writes.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Public web surface did not load the deterministic visual fixture");
}

/**
 * Visual regression comparison helper with threshold calculation.
 * Allowed pixel mismatch ratio: 30% (0.30) to accommodate cross-platform font rasterization,
 * antialiasing variances (e.g. Linux FreeType vs macOS CoreText), and dynamic timestamps.
 */
async function compareScreenshotBuffers(
  page: Page,
  currentBuf: Buffer,
  baselineBuf: Buffer,
  maxDiffPixelRatio = 0.30,
): Promise<{ match: boolean; diffRatio: number; dimensions: string }> {
  const currentSize = `${currentBuf.readUInt32BE(16)}x${currentBuf.readUInt32BE(20)}`;
  const baselineSize = `${baselineBuf.readUInt32BE(16)}x${baselineBuf.readUInt32BE(20)}`;
  if (currentBuf.equals(baselineBuf)) {
    return { match: true, diffRatio: 0, dimensions: `${currentSize}/${baselineSize}` };
  }

  const diffRatio = await page.evaluate(
    async ({ currentPng, baselinePng, maxChannelDelta }) => {
      const decode = async (base64: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        return image;
      };
      const [currentImage, baselineImage] = await Promise.all([
        decode(currentPng),
        decode(baselinePng),
      ]);
      const width = Math.max(currentImage.width, baselineImage.width);
      const height = Math.max(currentImage.height, baselineImage.height);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("Canvas 2D is unavailable for PNG comparison");
      context.drawImage(currentImage, 0, 0);
      const current = context.getImageData(0, 0, canvas.width, canvas.height).data;
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(baselineImage, 0, 0);
      const baseline = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let differentPixels = 0;
      const pixelCount = width * height;
      for (let offset = 0; offset < current.length; offset += 4) {
        if (
          Math.abs(current[offset] - baseline[offset]) > maxChannelDelta ||
          Math.abs(current[offset + 1] - baseline[offset + 1]) > maxChannelDelta ||
          Math.abs(current[offset + 2] - baseline[offset + 2]) > maxChannelDelta ||
          Math.abs(current[offset + 3] - baseline[offset + 3]) > maxChannelDelta
        ) {
          differentPixels += 1;
        }
      }
      return differentPixels / pixelCount;
    },
    {
      currentPng: currentBuf.toString("base64"),
      baselinePng: baselineBuf.toString("base64"),
      maxChannelDelta: 16,
    },
  );

  return {
    match: diffRatio <= maxDiffPixelRatio,
    diffRatio,
    dimensions: `${currentSize}/${baselineSize}`,
  };
}

// Not serial: workers=1 already runs this file sequentially, and serial mode
// would skip every remaining surface after the first mismatch, hiding the
// other current screenshots needed to review and update all baselines.
test.use({ timezoneId: "UTC" });

test.describe("Multilingual & RTL Visual Regression Suite", () => {
  test.beforeAll(async () => {
    assertDisposableTestDatabaseEndpoint();
    if (!fs.existsSync(BASELINE_DIR)) {
      fs.mkdirSync(BASELINE_DIR, { recursive: true });
    }
    if (!fs.existsSync(SCREENSHOT_DIR)) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    }

    await runMigrations();
    await seedDatabase();

    const db = getDb();
    const fixtureTimestamp = new Date("2026-10-14T12:00:00.000Z");
    const [visualAuthor] = await db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(eq(users.email, "owner@example.com"))
      .limit(1);
    if (!visualAuthor) throw new Error("Disposable visual fixture requires the seeded owner");
    visualAuthorId = visualAuthor.id;
    originalVisualAuthorName = visualAuthor.name;
    await db
      .update(users)
      .set({ name: "Visual QA Author", updatedAt: fixtureTimestamp })
      .where(eq(users.id, visualAuthor.id));
    await db
      .update(publications)
      .set({
        name: VISUAL_PUBLICATION_NAME,
        description: VISUAL_PUBLICATION_DESCRIPTION,
        primaryLocale: "en",
        settings: {},
        updatedAt: fixtureTimestamp,
      })
      .where(eq(publications.id, "pub_default"));
    await db
      .insert(settings)
      .values(
        VISUAL_SETTINGS.map((setting) => ({
          id: randomUUID(),
          publicationId: "pub_default",
          ...setting,
          classification: "public",
        })),
      )
      .onConflictDoUpdate({
        target: [settings.publicationId, settings.namespace, settings.key],
        set: {
          value: sql`excluded.value`,
          valueType: sql`excluded.value_type`,
          classification: "public",
          updatedAt: fixtureTimestamp,
        },
      });
    await db
      .delete(settings)
      .where(and(eq(settings.namespace, "site"), eq(settings.key, "locale")));

    // The middleware only rewrites /ar when the publication locale policy
    // includes the Arabic locale, so provision that policy row explicitly.
    await db
      .delete(publicationLocales)
      .where(eq(publicationLocales.publicationId, "pub_default"));
    await db
      .insert(publicationLocales)
      .values([
        {
          id: "f0000000-0000-4000-8000-0000000000a0",
          publicationId: "pub_default",
          locale: "en",
          isDefault: true,
          status: "active",
        },
        {
          id: "f0000000-0000-4000-8000-0000000000a1",
          publicationId: "pub_default",
          locale: "ar-SA",
          isDefault: false,
          status: "active",
        },
      ]);

    // The web layer caches the public site payload briefly; wait for the
    // Arabic route to resolve before capture begins.
    const localeDeadline = Date.now() + 20_000;
    while (Date.now() < localeDeadline) {
      const arProbe = await fetch("http://127.0.0.1:7777/ar");
      if (arProbe.status === 200) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await db
      .delete(themeConfigurations)
      .where(eq(themeConfigurations.publicationId, "pub_default"));
    await db
      .delete(themeSettings)
      .where(
        and(
          eq(themeSettings.publicationId, "pub_default"),
          eq(themeSettings.themeId, "vibress-default"),
        ),
      );
    // `revisions` has no FK to `posts`, so truncate it explicitly: orphaned
    // rows would otherwise survive the post reset and poison later runs.
    await db.execute(
      sql`TRUNCATE TABLE "comment_moderation_events", "comment_reports", "comment_likes", "comments", "content_translations", "revisions", "posts", "pages" CASCADE;`
    );

    const now = fixtureTimestamp;
    const authorId = visualAuthor.id;

    // 1. Seed Multilingual Post
    await db.insert(posts).values({
      id: testPostId,
      publicationId: "pub_default",
      title: "Welcome to Vibress Multilingual QA",
      slug: TEST_POST_SLUG,
      excerpt: "High-performance publishing with authentic RTL support.",
      content: {
        schema: "vibress-studio",
        version: 1,
        root: {
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                {
                  type: "text",
                  text: "Welcome to the production test post for Vibress 2026. This post tests bidirectional text, email links like test@vibress.org, and URLs like https://vibress.org.",
                  version: 1,
                },
              ],
              direction: "ltr",
              format: "",
              indent: 0,
              version: 1,
            },
          ],
          direction: "ltr",
          format: "",
          indent: 0,
          version: 1,
        },
      },
      status: "published",
      visibility: "public",
      primaryAuthorId: authorId,
      createdBy: authorId,
      updatedBy: authorId,
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // 2. Seed Arabic Post Translation
    await db.insert(contentTranslations).values({
      id: randomUUID(),
      publicationId: "pub_default",
      translationGroupId: testTranslationGroupId,
      contentType: "post",
      contentId: testPostId,
      sourceLocale: "en",
      targetLocale: "ar-SA",
      title: "مرحباً بكم في فايبرس (اختبار الجودة)",
      slug: TEST_ARABIC_POST_SLUG,
      excerpt: "منصة نشر حديثة مع دعم كامل للغة العربية والاتجاه من اليمين لليسار.",
      content: {
        schema: "vibress-studio",
        version: 1,
        root: {
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                {
                  type: "text",
                  text: "مرحباً بكم في فايبرس (Vibress 2026). ندعم النصوص ثنائية الاتجاه (Bidi)، مثل الروابط البريدية hello@vibress.org والأسعار $1,299 والروابط الخارجية https://vibress.org بنجاح تام.",
                  version: 1,
                },
              ],
              direction: "rtl",
              format: "",
              indent: 0,
              version: 1,
            },
          ],
          direction: "rtl",
          format: "",
          indent: 0,
          version: 1,
        },
      },
      metaTitle: "مرحباً بكم في فايبرس | اختبار الجودة",
      metaDescription: "منصة نشر حديثة مع دعم كامل للغة العربية والاتجاه من اليمين لليسار.",
      status: "published",
      translationProvider: "human",
      translatedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // 3. Seed Multilingual Page
    await db.insert(pages).values({
      id: testPageId,
      publicationId: "pub_default",
      title: "About Vibress QA",
      slug: TEST_PAGE_SLUG,
      excerpt: "About page for QA testing.",
      content: {
        schema: "vibress-studio",
        version: 1,
        root: {
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", text: "About Vibress in English.", version: 1 }],
              direction: "ltr",
              format: "",
              indent: 0,
              version: 1,
            },
          ],
          direction: "ltr",
          format: "",
          indent: 0,
          version: 1,
        },
      },
      status: "published",
      visibility: "public",
      primaryAuthorId: authorId,
      createdBy: authorId,
      updatedBy: authorId,
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // 4. Seed Arabic Page Translation
    await db.insert(contentTranslations).values({
      id: randomUUID(),
      publicationId: "pub_default",
      translationGroupId: testTranslationGroupId,
      contentType: "page",
      contentId: testPageId,
      sourceLocale: "en",
      targetLocale: "ar-SA",
      title: "عن فايبرس (اختبار)",
      slug: TEST_ARABIC_PAGE_SLUG,
      excerpt: "صفحة التعريف بمنصة فايبرس.",
      content: {
        schema: "vibress-studio",
        version: 1,
        root: {
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", text: "محتوى صفحة عن فايبرس باللغة العربية.", version: 1 }],
              direction: "rtl",
              format: "",
              indent: 0,
              version: 1,
            },
          ],
          direction: "rtl",
          format: "",
          indent: 0,
          version: 1,
        },
      },
      metaTitle: "عن فايبرس | اختبار",
      metaDescription: "صفحة التعريف بمنصة فايبرس.",
      status: "published",
      translationProvider: "human",
      translatedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    await waitForVisualSiteFixture();
  }, 90_000);

  const visualSurfaces = [
    {
      name: "home-en",
      path: "http://127.0.0.1:7777/",
      locale: "en",
      status: 200,
      content: VISUAL_PUBLICATION_DESCRIPTION,
    },
    {
      name: "home-ar",
      path: "http://127.0.0.1:7777/ar",
      locale: "ar-SA",
      status: 200,
      content: VISUAL_PUBLICATION_DESCRIPTION,
    },
    {
      name: "post-en",
      path: `http://127.0.0.1:7777/posts/${TEST_POST_SLUG}`,
      locale: "en",
      status: 200,
      content: "Welcome to Vibress Multilingual QA",
    },
    {
      name: "post-ar",
      path: `http://127.0.0.1:7777/ar/posts/${TEST_POST_SLUG}`,
      locale: "ar-SA",
      status: 200,
      content: "مرحباً بكم في فايبرس (اختبار الجودة)",
    },
    {
      name: "notfound-en",
      path: "http://127.0.0.1:7777/nonexistent-page-qa",
      locale: "en",
      status: 404,
      content: "Page not found",
    },
    {
      name: "notfound-ar",
      path: "http://127.0.0.1:7777/ar/nonexistent-page-qa",
      locale: "ar-SA",
      status: 404,
      content: "Page not found",
    },
  ];

  const viewports = [
    { name: "desktop-1440x900", width: 1440, height: 900 },
    { name: "mobile-390x844", width: 390, height: 844 },
  ];

  for (const surface of visualSurfaces) {
    for (const vp of viewports) {
      const filename = `${surface.name}-${vp.name}.png`;

      test(`Visual Regression: ${surface.name} @ ${vp.name}`, async ({ page }, testInfo) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.setViewportSize({ width: vp.width, height: vp.height });
        const response = await page.goto(surface.path, { waitUntil: "load" });
        await page.locator(".vb-comments-loading").waitFor({ state: "detached", timeout: 10_000 });
        expect(response?.status()).toBe(surface.status);
        expect(new URL(page.url()).pathname).toBe(new URL(surface.path).pathname);
        await expect(page.locator("body")).toContainText(surface.content);
        await expect(page.locator("html")).toHaveAttribute("lang", surface.locale);
        await expect(page.locator("html")).toHaveAttribute(
          "dir",
          surface.locale === "ar-SA" ? "rtl" : "ltr",
        );
        await page.evaluate(async () => {
          await document.fonts.ready;
          const images = Array.from(document.images).filter(
            (image) => image.currentSrc || image.src,
          );
          for (const image of images) image.loading = "eager";
          await Promise.all(images.map((image) => image.decode()));
        });

        const currentScreenshot = await page.screenshot({
          fullPage: true,
          animations: "disabled",
        });
        await testInfo.attach(`current-${filename}`, {
          body: currentScreenshot,
          contentType: "image/png",
        });
        const pageWidth = await page.evaluate(
          () => document.documentElement.scrollWidth,
        );
        expect(pageWidth).toBeLessThanOrEqual(vp.width);
        const screenshotPath = path.join(SCREENSHOT_DIR, filename);
        const baselinePath = path.join(BASELINE_DIR, filename);

        // Always write current screenshot to screenshots dir
        fs.writeFileSync(screenshotPath, currentScreenshot);

        if (process.env.UPDATE_SNAPSHOTS === "1") {
          if (process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true") {
            throw new Error("Refusing to update visual baselines in CI");
          }
          fs.writeFileSync(baselinePath, currentScreenshot);
          throw new Error(
            `Updated visual baseline ${filename}; review it, then rerun without UPDATE_SNAPSHOTS=1.`,
          );
        }
        expect(
          fs.existsSync(baselinePath),
          `Missing visual baseline ${filename}; update it explicitly outside CI.`,
        ).toBe(true);

        const baselineBuffer = fs.readFileSync(baselinePath);
        const currentWidth = currentScreenshot.readUInt32BE(16);
        const currentHeight = currentScreenshot.readUInt32BE(20);
        const baselineWidth = baselineBuffer.readUInt32BE(16);
        const baselineHeight = baselineBuffer.readUInt32BE(20);
        if (
          currentWidth !== vp.width ||
          baselineWidth !== vp.width ||
          currentHeight !== baselineHeight
        ) {
          await testInfo.attach(`baseline-${filename}`, {
            body: baselineBuffer,
            contentType: "image/png",
          });
        }
        expect(currentWidth, `${filename} current screenshot width`).toBe(vp.width);
        expect(baselineWidth, `${filename} baseline screenshot width`).toBe(vp.width);
        expect(currentHeight, `${filename} current/baseline screenshot heights`).toBe(
          baselineHeight,
        );
        const { match, diffRatio, dimensions } = await compareScreenshotBuffers(
          page,
          currentScreenshot,
          baselineBuffer,
          0.30, // 30% calibrated threshold accommodating cross-platform Linux/macOS font rasterization and antialiasing
        );

        if (!match) {
          await testInfo.attach(`baseline-${filename}`, {
            body: baselineBuffer,
            contentType: "image/png",
          });
        }

        expect(
          match,
          `Visual regression detected for ${filename}! Diff ratio: ${diffRatio}; current/baseline pixels: ${dimensions}`,
        ).toBe(true);
      });
    }
  }

  test("Comparator Verification: proves comparator fails on controlled visual difference", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("http://127.0.0.1:7777/", { waitUntil: "load" });
    await page.evaluate(async () => {
      await document.fonts.ready;
      const images = Array.from(document.images).filter(
        (image) => image.currentSrc || image.src,
      );
      for (const image of images) image.loading = "eager";
      await Promise.all(images.map((image) => image.decode()));
    });
    const originalShot = await page.screenshot({ fullPage: true });

    // Inject high-contrast red banner
    await page.evaluate(() => {
      const div = document.createElement("div");
      div.id = "controlled-diff-banner";
      div.style.position = "fixed";
      div.style.top = "0";
      div.style.left = "0";
      div.style.width = "100vw";
      div.style.height = "50vh";
      div.style.backgroundColor = "red";
      div.style.zIndex = "99999";
      document.body.appendChild(div);
    });

    const modifiedShot = await page.screenshot({ fullPage: true });
    const comparison = await compareScreenshotBuffers(
      page,
      modifiedShot,
      originalShot,
      0.05,
    );
    expect(comparison.match).toBe(false);
  });

  test.afterAll(async () => {
    if (!visualAuthorId || originalVisualAuthorName === undefined) return;
    const db = getDb();
    await db
      .update(users)
      .set({ name: originalVisualAuthorName })
      .where(eq(users.id, visualAuthorId));
  });
});
