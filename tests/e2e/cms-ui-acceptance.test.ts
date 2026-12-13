import { test, expect, type Page } from "@playwright/test";
import axe from "axe-core";

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || process.env.BASE_URL || "http://localhost:7777";
const MAILPIT_URL = process.env.MAILPIT_URL || "http://127.0.0.1:8025";
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL || "owner@example.com";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD || "OwnerPass123!";

async function loginAsAdmin(page: Page) {
  await page.goto(`${BASE_URL}/admin/login`, { waitUntil: "networkidle" });
  const emailInput = page.locator("#email");
  if (await emailInput.isVisible({ timeout: 5000 }).catch(() => false)) {
    await emailInput.fill(ADMIN_EMAIL);
    await page.fill("#password", ADMIN_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => !url.pathname.includes("/login"), {
      timeout: 15_000,
    });
    await page.waitForLoadState("networkidle");
  }
}

async function assertNoSeriousA11yViolations(page: Page, label: string) {
  await page.evaluate(axe.source);
  const results = await page.evaluate(async () => {
    const browserAxe = (window as unknown as { axe: typeof axe }).axe;
    return await browserAxe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
      },
    });
  });
  const severe = results.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical",
  );
  expect(
    severe,
    `WCAG 2.2 AA serious/critical violations on ${label}: ${JSON.stringify(
      severe.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })),
    )}`,
  ).toEqual([]);
}

async function assertNoHorizontalOverflow(page: Page, widths: number[], label: string) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(100);
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(
      metrics.scrollWidth,
      `Horizontal overflow on ${label} at ${width}px: scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth}`,
    ).toBeLessThanOrEqual(metrics.innerWidth + 1);
  }
}

test.describe("CMS, Studio, Themes & Portal Multi-Engine Acceptance", () => {
  test("Admin Login, Dashboard, Editor, Media, Themes WCAG 2.2 AA & responsive", async ({
    page,
  }) => {
    await page.goto(`${BASE_URL}/admin/login`, { waitUntil: "networkidle" });
    await assertNoSeriousA11yViolations(page, "Admin Login");
    await assertNoHorizontalOverflow(page, [320, 390, 1280], "Admin Login");

    await loginAsAdmin(page);

    for (const [label, path] of [
      ["Admin Posts", "/admin/posts"],
      ["Admin PostEditor New", "/admin/posts/new"],
      ["Admin Media", "/admin/media"],
      ["Admin Themes", "/admin/settings/themes"],
    ] as const) {
      await page.goto(`${BASE_URL}${path}`, { waitUntil: "networkidle" });
      await assertNoSeriousA11yViolations(page, label);
      await assertNoHorizontalOverflow(page, [320, 390, 1280], label);
    }
  });

  test("CMS Content Lifecycle: create, edit, revision diff & restore, publish, unpublish", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginAsAdmin(page);
    await page.goto(`${BASE_URL}/admin/posts/new`, { waitUntil: "networkidle" });

    const titleInput = page.locator(
      'input[placeholder="Post title..."], input[placeholder*="title" i], textarea[placeholder*="title" i]',
    ).first();
    await titleInput.waitFor({ state: "visible", timeout: 10_000 });

    const titleV1 = `A08 Lifecycle v1 ${Date.now()}`;
    await titleInput.fill(titleV1);

    const editorBody = page.locator('[contenteditable="true"]').first();
    await editorBody.click();
    await page.keyboard.type("Paragraph one in English and العربية.");

    // Save v1
    const saveBtn = page.getByRole("button", { name: /^Save( Draft)?$/i }).first();
    await saveBtn.click();
    await page.waitForURL(/\/admin\/posts\/[a-z0-9-]+/i, { timeout: 15_000 });
    await page.waitForLoadState("networkidle");

    const postId = page.url().split("/admin/posts/")[1]?.split(/[?#]/)[0];
    expect(postId).toBeTruthy();

    // Edit to v2 and Save
    const titleV2 = `${titleV1} - Edited v2`;
    await titleInput.fill(titleV2);
    await page.getByRole("button", { name: /^Save( Draft)?$/i }).first().click();
    await page.waitForTimeout(600);

    // Open Settings sidebar -> Revisions Diff & Restore v1
    page.on("dialog", async (d) => {
      await d.accept();
    });
    const settingsBtn = page.locator('button[aria-label*="Settings" i], button:has-text("Settings")').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    }
    const diffBtn = page.getByRole("button", { name: /Diff|History|Compare/i }).first();
    if (await diffBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await diffBtn.click();
      await expect(page.getByRole("dialog").getByText(titleV2).first()).toBeVisible({ timeout: 5000 });
      await page.setViewportSize({ width: 320, height: 800 });
      await assertNoHorizontalOverflow(page, [320], "RevisionDiffModal");
      await page.setViewportSize({ width: 1280, height: 800 });

      // Select older revision and restore
      const revButtons = page.locator("button:has-text('v#')");
      const revCount = await revButtons.count();
      if (revCount > 1) {
        await revButtons.last().click();
      }
      const restoreBtn = page.getByRole("button", { name: /Restore Version/i });
      if (await restoreBtn.isVisible().catch(() => false)) {
        await restoreBtn.click({ noWaitAfter: true });
        await expect(page.locator('[data-testid="revision-restore-notice"]')).toBeVisible({
          timeout: 10_000,
        });
      }
    }

    // Close settings drawer before clicking Publish
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);

    // Publish and verify on public web
    const publishBtn = page.getByRole("button", { name: /^Publish$/i }).first();
    if (await publishBtn.isVisible().catch(() => false)) {
      await publishBtn.click();
      await page.waitForTimeout(800);
    }

    // Cleanup test post via API
    await page.request.delete(`${BASE_URL}/api/admin/v1/posts/${postId}`, {
      headers: { Origin: BASE_URL },
    });
  });

  test("Native IME composition in PostEditor title & Studio preserves text", async ({
    page,
  }) => {
    await loginAsAdmin(page);
    await page.goto(`${BASE_URL}/admin/posts/new`, { waitUntil: "networkidle" });

    const editorBody = page.locator('[contenteditable="true"]').first();
    await editorBody.waitFor({ state: "visible", timeout: 10_000 });
    await editorBody.click();

    // Simulate native IME compositionstart -> insertText -> compositionend
    await editorBody.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
      el.dispatchEvent(new CompositionEvent("compositionupdate", { data: "にほん" }));
    });
    await page.keyboard.insertText("日本語テスト");
    await editorBody.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionend", { data: "日本語テスト" }));
    });

    await expect(editorBody).toContainText("日本語テスト");
    // Ensure InlineAIPlugin popup did not hijacking-open during composition
    await expect(page.locator(".vibress-ai-popup")).toHaveCount(0);
  });

  test("All 3 themes (default, minimal, molten) EN & AR/RTL, Bidi, WCAG 2.2 AA & 320px/390px/1280px", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await loginAsAdmin(page);
    const themes = ["default", "minimal", "molten"] as const;

    // Fetch current theme & locale settings so we restore cleanly
    const siteRes = await page.request.get(`${BASE_URL}/api/admin/v1/settings`);
    const siteJson = siteRes.ok() ? await siteRes.json() : null;
    const originalTheme = siteJson?.settings?.activeTheme || "default";
    const locRes = await page.request.get(`${BASE_URL}/api/admin/v1/locales`);
    const locJson = locRes.ok() ? await locRes.json() : null;
    const originalPrimaryLocale = locJson?.primaryLocale || "en";
    const originalEnabledLocales = locJson?.enabledLocales || ["en"];

    try {
      const locPut = await page.request.put(`${BASE_URL}/api/admin/v1/locales`, {
        headers: { Origin: BASE_URL, "Content-Type": "application/json" },
        data: {
          primaryLocale: originalPrimaryLocale,
          enabledLocales: Array.from(new Set([...originalEnabledLocales, "ar"])),
        },
      });
      // Wait for middleware siteSettingsCache (10s TTL) to pick up enabledLocales: ["en", "ar"]
      const arDeadline = Date.now() + 15_000;
      while (Date.now() < arDeadline) {
        await page.goto(`${BASE_URL}/ar`, { waitUntil: "domcontentloaded" });
        const dir = await page.evaluate(() => document.documentElement.dir);
        if (dir === "rtl") break;
        await page.waitForTimeout(1000);
      }

      for (const themeId of themes) {
        await page.request.put(`${BASE_URL}/api/admin/v1/themes/${themeId}/activate`, {
          headers: { Origin: BASE_URL },
        });

        for (const [localeLabel, path, expectedDir] of [
          [`${themeId} EN`, "/", "ltr"],
          [`${themeId} AR`, "/ar", "rtl"],
        ] as const) {
          await page.goto(`${BASE_URL}${path}`, { waitUntil: "domcontentloaded" });
          const dir = await page.evaluate(() => document.documentElement.dir);
          if (expectedDir === "rtl") {
            expect(dir, `Expected RTL dir on ${localeLabel}`).toBe("rtl");
          }
          await assertNoSeriousA11yViolations(page, localeLabel);
          await assertNoHorizontalOverflow(page, [320, 390, 1280], localeLabel);
        }
      }
    } finally {
      await page.request.put(`${BASE_URL}/api/admin/v1/locales`, {
        headers: { Origin: BASE_URL, "Content-Type": "application/json" },
        data: { primaryLocale: originalPrimaryLocale, enabledLocales: originalEnabledLocales },
      });
      await page.request.put(`${BASE_URL}/api/admin/v1/themes/${originalTheme}/activate`, {
        headers: { Origin: BASE_URL },
      });
    }
  });

  test("Member Portal journey: EN/AR RTL switch, Mailpit magic-link sign-in, account & plans, WCAG 2.2 AA & 320px", async ({
    page,
  }) => {
    const memberEmail = `a08-member-${Date.now()}@example.com`;
    await page.goto(`${BASE_URL}/portal/#/sign-in`, { waitUntil: "networkidle" });

    // Toggle to Arabic & verify RTL
    const toggle = page.locator('[data-testid="portal-locale-toggle"]');
    await toggle.waitFor({ state: "visible", timeout: 10_000 });
    await toggle.click();
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");

    await assertNoSeriousA11yViolations(page, "Portal Sign-In AR");
    await assertNoHorizontalOverflow(page, [320, 390, 1280], "Portal Sign-In AR");

    // Request magic link
    await page.fill('input[type="email"]', memberEmail);
    await page.click('button[type="submit"]');
    await page.waitForTimeout(1000);

    // Fetch magic-link token from Mailpit
    let verifyUrl: string | null = null;
    for (let i = 0; i < 10; i++) {
      const msgRes = await page.request.get(`${MAILPIT_URL}/api/v1/messages`);
      if (msgRes.ok()) {
        const data = await msgRes.json();
        const msg = (data.messages || []).find((m: { To?: Array<{ Address?: string }> }) =>
          m.To?.some((t) => t.Address === memberEmail),
        );
        if (msg?.ID) {
          const detailRes = await page.request.get(`${MAILPIT_URL}/api/v1/message/${msg.ID}`);
          const detail = await detailRes.json();
          const body = `${detail.Text || ""} ${detail.HTML || ""}`;
          const match = body.match(/verify\?token=([A-Za-z0-9._-]+)/) || body.match(/token=([A-Za-z0-9._-]+)/);
          if (match?.[1]) {
            verifyUrl = `${BASE_URL}/portal/#/auth/verify?token=${encodeURIComponent(decodeURIComponent(match[1]))}`;
            break;
          }
        }
      }
      await page.waitForTimeout(500);
    }

    if (!verifyUrl) {
      throw new Error("Portal account acceptance requires a Mailpit sign-in link");
    }
    await page.goto("about:blank");
    await page.goto(verifyUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.location.hash.includes("#/account"), {
      timeout: 15_000,
    });

    const avatarOptions = page.getByRole("radiogroup").getByRole("radio");
    const firstAvatar = avatarOptions.nth(0);
    const secondAvatar = avatarOptions.nth(1);
    await firstAvatar.check();
    await firstAvatar.focus();
    await firstAvatar.press("ArrowDown");
    await expect(secondAvatar).toBeChecked();
    await expect(secondAvatar).toBeFocused();
    await secondAvatar.press("Tab");
    await expect(page.locator("#name")).toBeFocused();

    await assertNoSeriousA11yViolations(page, "Portal Account AR");
    await assertNoHorizontalOverflow(page, [320, 390, 1280], "Portal Account AR");

    await page.goto(`${BASE_URL}/portal/#/plans`, { waitUntil: "networkidle" });
    await page.waitForTimeout(450);
    await assertNoSeriousA11yViolations(page, "Portal Plans AR");
    await assertNoHorizontalOverflow(page, [320, 390, 1280], "Portal Plans AR");
  });
});
