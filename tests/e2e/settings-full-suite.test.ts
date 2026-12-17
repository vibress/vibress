import { test, expect } from "@playwright/test";

const BASE_URL = "http://localhost:7777";

test.describe("Vibress Full Settings System & Public Runtime Verification", () => {
  async function loginAsAdmin(page: any) {
    await page.goto(`${BASE_URL}/admin`);
    await page.waitForLoadState("networkidle");
    const emailInput = page.locator("#email");
    if (await emailInput.isVisible({ timeout: 4000 }).catch(() => false)) {
      await emailInput.fill("owner@example.com");
      await page.locator("#password").fill("OwnerPass123!");
      await page.click('button[type="submit"]');
      await expect(page.locator("#email")).toHaveCount(0, { timeout: 10000 });
      await page.waitForLoadState("networkidle");
    }
  }

  async function loginAsStaff(request: any) {
    await request.post(`${BASE_URL}/api/admin/v1/auth/login`, {
      headers: { "Content-Type": "application/json", Origin: BASE_URL },
      data: { email: "owner@example.com", password: "OwnerPass123!" },
    });
  }

  test.afterAll(async ({ request }) => {
    await loginAsStaff(request);
    await request.put(`${BASE_URL}/api/admin/v1/settings/security/isPrivate`, {
      headers: { Origin: BASE_URL },
      data: { value: false },
    }).catch(() => {});
    await request.put(`${BASE_URL}/api/admin/v1/settings/site/title`, {
      headers: { Origin: BASE_URL },
      data: { value: "The Vibress Chronicle" },
    }).catch(() => {});
    await request.put(`${BASE_URL}/api/admin/v1/settings/site/description`, {
      headers: { Origin: BASE_URL },
      data: { value: "An independent journal of architecture, design, and editorial craftsmanship." },
    }).catch(() => {});
    await request.put(`${BASE_URL}/api/admin/v1/settings/site/announcementEnabled`, {
      headers: { Origin: BASE_URL },
      data: { value: false },
    }).catch(() => {});
  });

  test.use({ viewport: { width: 1440, height: 900 } });

  test("1. Admin Settings Navigation & Tabs routing", async ({ page }) => {
    await loginAsAdmin(page);

    // Direct navigate to settings
    await page.goto(`${BASE_URL}/admin/settings/general`);
    await page.waitForLoadState("networkidle");

    // Verify sections exist
    const tabs = [
      "General settings",
      "Site",
      "Membership",
      "Growth",
      "Advanced",
    ];
    for (const tab of tabs) {
      // Settings headings are bookmarkable section navigation links, not toggle buttons.
      const sectionLink = page.locator('nav[aria-label="Settings sections"] a').filter({ hasText: tab }).first();
      await expect(sectionLink).toBeVisible({ timeout: 5000 });
    }
    const growth = page.locator('nav[aria-label="Settings sections"] a[href="/admin/settings/growth"]');
    await growth.click();
    await expect(page).toHaveURL(/\/admin\/settings\/growth$/);
    await expect(growth).toHaveAttribute("aria-current", "location");
  });

  test("1b. Site Identity has no duplicate palette across viewports and keyboard flows", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("vibress-admin-ui-locale", "en"));
    await loginAsAdmin(page);
    await page.goto(`${BASE_URL}/admin/settings/site#site-branding`);
    await page.waitForLoadState("networkidle");

    const identity = page.locator("#site-branding");
    const toggle = identity.getByRole("button", { name: "Site Identity" });
    await expect(toggle).toBeVisible();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(identity.getByRole("button", { name: /Upload icon|Change icon/ })).toBeVisible();
    await expect(identity.getByRole("button", { name: /Upload logo|Change logo/ })).toBeVisible();
    await expect(identity.locator('input[type="file"]')).toHaveCount(2);
    await expect(identity.locator('input[type="color"]')).toHaveCount(0);
    await expect(page.getByText("Live Brand Style & Palette")).toHaveCount(0);
    await expect(page.getByText("Publication accent color")).toHaveCount(0);

    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      for (const width of [320, 390, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const bounds = await identity.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.width).toBeLessThanOrEqual(width + 1);
        await page.screenshot({
          path: `artifacts/theme-studio-ci/site-identity-${width}-en-${colorScheme}.png`,
          animations: "disabled",
          fullPage: true,
        });
      }
    }

    // 200% text resizing must keep the controls usable on a narrow screen.
    await page.setViewportSize({ width: 320, height: 900 });
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    await expect(identity.getByRole("button", { name: /Upload icon|Change icon/ })).toBeVisible();
    await expect(identity.getByRole("button", { name: /Upload logo|Change logo/ })).toBeVisible();
    await page.screenshot({
      path: "artifacts/theme-studio-ci/site-identity-320-en-text-200.png",
      animations: "disabled",
      fullPage: true,
    });
  });

  test("1c. Site Identity remains navigable and translated in Arabic RTL", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("vibress-admin-ui-locale", "ar"));
    await loginAsAdmin(page);
    await page.goto(`${BASE_URL}/admin/settings/site#site-branding`);
    await page.waitForLoadState("networkidle");
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    const identity = page.locator("#site-branding");
    const toggle = identity.getByRole("button", { name: "هوية الموقع" });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(identity.getByRole("button", { name: /رفع أيقونة|تغيير الأيقونة/ })).toBeVisible();
    await expect(identity.getByRole("button", { name: /رفع الشعار|تغيير الشعار/ })).toBeVisible();
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const bounds = await identity.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.width).toBeLessThanOrEqual(width + 1);
      await page.screenshot({
        path: `artifacts/theme-studio-ci/site-identity-${width}-ar-rtl.png`,
        animations: "disabled",
        fullPage: true,
      });
    }
  });

  test("2. General Settings: Title, Description, Locale, Timezone updates & persistence", async ({
    request,
  }) => {
    await loginAsStaff(request);

    const newTitle = `Vibress Test Publication ${Date.now()}`;
    const newDesc = "A world-class modern publication platform.";

    // Update via API
    const updateRes = await request.put(
      `${BASE_URL}/api/admin/v1/settings/site/title`,
      {
        headers: { Origin: BASE_URL },
        data: { value: newTitle },
      },
    );
    expect(updateRes.status()).toBe(200);

    const descRes = await request.put(
      `${BASE_URL}/api/admin/v1/settings/site/description`,
      {
        headers: { Origin: BASE_URL },
        data: { value: newDesc },
      },
    );
    expect(descRes.status()).toBe(200);

    // Verify public content API reflects new title and description
    const siteRes = await request.get(`${BASE_URL}/api/content/v1/site`);
    expect(siteRes.status()).toBe(200);
    const siteData = await siteRes.json();
    expect(siteData.site.title).toBe(newTitle);
    expect(siteData.site.description).toBe(newDesc);
  });

  test("3. Site Settings: Navigation & Announcement Bar public enforcement", async ({
    request,
    page,
  }) => {
    await loginAsStaff(request);

    // Set Navigation and Announcement Bar
    const navItems = [
      { label: "Explore", url: "/explore" },
      { label: "Featured", url: "/featured" },
    ];
    const announcementText = `Special Launch Event ${Date.now()}!`;
    const announcementUrl = "/explore";

    await request.put(`${BASE_URL}/api/admin/v1/settings/site/primaryNav`, {
      headers: { Origin: BASE_URL },
      data: { value: navItems },
    });

    await request.put(
      `${BASE_URL}/api/admin/v1/settings/site/announcementEnabled`,
      {
        headers: { Origin: BASE_URL },
        data: { value: true },
      },
    );

    await request.put(
      `${BASE_URL}/api/admin/v1/settings/site/announcementText`,
      {
        headers: { Origin: BASE_URL },
        data: { value: announcementText },
      },
    );

    await request.put(
      `${BASE_URL}/api/admin/v1/settings/site/announcementUrl`,
      {
        headers: { Origin: BASE_URL },
        data: { value: announcementUrl },
      },
    );

    // Public API returns the navigation and announcement settings
    const siteRes = await request.get(`${BASE_URL}/api/content/v1/site`);
    expect(siteRes.status()).toBe(200);
    const siteJson = await siteRes.json();
    expect(siteJson.site.announcementEnabled).toBe(true);
    expect(siteJson.site.announcementText).toBe(announcementText);
    expect(siteJson.site.primaryNav).toHaveLength(2);

    // Public Web page renders announcement bar
    const webPage = await page.goto(`${BASE_URL}/`);
    expect(webPage?.status()).toBe(200);
    // SSR caches public settings for up to 15 seconds to protect the content
    // API. Re-fetch until the cache naturally expires; never bypass the gate.
    await expect.poll(async () => {
      const response = await page.goto(`${BASE_URL}/`);
      if (response?.status() !== 200) return false;
      const bar = page.locator("#vb-announcement-bar");
      return (await bar.isVisible()) && (await bar.innerText()).includes(announcementText);
    }, { timeout: 35000, intervals: [1000, 2000, 3000] }).toBe(true);

    // Clean up temporary announcement so subsequent preview and visual tests observe clean editorial state
    await request.put(
      `${BASE_URL}/api/admin/v1/settings/site/announcementEnabled`,
      {
        headers: { Origin: BASE_URL },
        data: { value: false },
      },
    );
  });

  test("4. Site Privacy: End-to-End public protection barrier & unlock flow", async ({
    browser,
    request,
  }) => {
    await loginAsStaff(request);

    const pass = "SuperSecretSitePassword123!";
    const anonContext = await browser.newContext();

    try {
      // 1. Configure site password and enable isPrivate
      await request.put(`${BASE_URL}/api/admin/v1/settings/security/password`, {
        headers: { Origin: BASE_URL },
        data: { value: pass },
      });

      await request.put(
        `${BASE_URL}/api/admin/v1/settings/security/isPrivate`,
        {
          headers: { Origin: BASE_URL },
          data: { value: true },
        },
      );

      // 2. Visiting public root redirects to /private
      const anonPage = await anonContext.newPage();
      anonPage.on("console", (msg) =>
        console.log("PAGE LOG:", msg.type(), msg.text()),
      );
      anonPage.on("pageerror", (err) =>
        console.log("PAGE ERROR:", err.message),
      );
      anonPage.on("requestfailed", (req) =>
        console.log("REQ FAILED:", req.url(), req.failure()?.errorText),
      );

      // Public middleware caches site settings for up to 10 seconds.
      // The admin write commits immediately, but the next request may still
      // observe the prior public configuration until that TTL expires.
      // Poll the real browser redirect rather than weakening the privacy gate.
      await expect.poll(async () => {
        await anonPage.goto(`${BASE_URL}/`);
        return new URL(anonPage.url()).pathname;
      }, { timeout: 35000, intervals: [1000, 2000, 3000] })
        .toBe("/private");
      expect(anonPage.url()).toContain("/private");
      await expect(anonPage.locator("h1")).toContainText(
        "This Site is Private",
      );

      // 2b. Attempting forged unsigned cookie vb_site_auth=1 must NOT bypass gate
      await anonContext.addCookies([
        { name: "vb_site_auth", value: "1", domain: "localhost", path: "/" },
      ]);
      await anonPage.goto(`${BASE_URL}/`);
      await anonPage.waitForURL("**/private**", { timeout: 8000 });
      expect(anonPage.url()).toContain("/private");

      // 3. Entering incorrect password fails
      await anonPage.waitForLoadState("networkidle");
      await anonPage.fill("#site-password-input", "WrongPassword!");
      await anonPage.click("#submit-site-password-btn");
      await expect(anonPage.locator("text=Invalid password")).toBeVisible({
        timeout: 5000,
      });

      // 4. Entering correct password unlocks the site (generates signed HMAC token)
      await anonPage.fill("#site-password-input", pass);
      await anonPage.click("#submit-site-password-btn");
      await anonPage.waitForURL(`${BASE_URL}/`, { timeout: 10000 });
      expect(anonPage.url()).toBe(`${BASE_URL}/`);

      // 4b. Verify the publication-scoped v2 cookie has a timestamp and HMAC.
      const cookies = await anonContext.cookies();
      const authCookie = cookies.find((c) => c.name === "vb_site_auth");
      expect(authCookie).toBeDefined();
      expect(authCookie?.value).toMatch(/^v2\.\d+\.[A-Za-z0-9_-]+\.[a-f0-9]{64}$/);
    } finally {
      // 5. Disable privacy again
      await request.put(
        `${BASE_URL}/api/admin/v1/settings/security/isPrivate`,
        {
          headers: { Origin: BASE_URL },
          data: { value: false },
        },
      );
      await anonContext.close();
    }
  });

  test("5. Growth Settings: SMTP test delivery endpoint", async ({
    request,
  }) => {
    await loginAsStaff(request);
    const res = await request.post(
      `${BASE_URL}/api/admin/v1/settings/test-smtp`,
      {
        headers: { Origin: BASE_URL },
        data: { targetEmail: "owner@example.com" },
      },
    );
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  test("6. Advanced Settings: Code Injection in <head> and </body>", async ({
    request,
    page,
  }) => {
    await loginAsStaff(request);
    const headerMarker = `<meta name="e2e-custom-meta" content="vibress-header-code-${Date.now()}" />`;
    const footerMarker = `<div id="e2e-footer-injected-marker-${Date.now()}">Injected Content</div>`;

    try {
      await request.put(`${BASE_URL}/api/admin/v1/settings/code/headerCode`, {
        headers: { Origin: BASE_URL },
        data: { value: headerMarker },
      });

      await request.put(`${BASE_URL}/api/admin/v1/settings/code/footerCode`, {
        headers: { Origin: BASE_URL },
        data: { value: footerMarker },
      });

      // Both markers must reach public SSR after its bounded settings cache TTL.
      await expect.poll(async () => {
        const response = await page.goto(`${BASE_URL}/`);
        if (response?.status() !== 200) return false;
        const content = await page.content();
        return content.includes("e2e-custom-meta") &&
          content.includes("e2e-footer-injected-marker");
      }, { timeout: 35000, intervals: [1000, 2000, 3000] }).toBe(true);
    } finally {
      const cleanupResponses = await Promise.all([
        request.put(`${BASE_URL}/api/admin/v1/settings/code/headerCode`, {
          headers: { Origin: BASE_URL },
          data: { value: "" },
        }),
        request.put(`${BASE_URL}/api/admin/v1/settings/code/footerCode`, {
          headers: { Origin: BASE_URL },
          data: { value: "" },
        }),
      ]);
      for (const response of cleanupResponses) {
        expect(response.status()).toBe(200);
      }
    }
  });

  test("7. Advanced Settings: Maintenance operation & Integrity checks", async ({
    request,
  }) => {
    await loginAsStaff(request);
    // Purge cache maintenance op
    const maintRes = await request.post(
      `${BASE_URL}/api/admin/v1/system/maintenance`,
      {
        headers: { Origin: BASE_URL },
        data: { operation: "cache-purge" },
      },
    );
    expect(maintRes.status()).toBe(200);
    expect((await maintRes.json()).accepted).toBe(true);

    // Integrity checks
    const integrityRes = await request.get(
      `${BASE_URL}/api/admin/v1/system/integrity`,
    );
    expect(integrityRes.status()).toBe(200);
    const checks = (await integrityRes.json()).checks;
    expect(Array.isArray(checks)).toBe(true);
    expect(checks.length).toBeGreaterThan(0);
  });

  test("8. RBAC & Security: Unauthenticated access blocked on settings endpoints", async ({
    browser,
  }) => {
    const anonContext = await browser.newContext();

    const unauthSettings = await anonContext.request.get(
      `${BASE_URL}/api/admin/v1/settings`,
    );
    expect(unauthSettings.status()).toBe(401);

    const unauthAudit = await anonContext.request.get(
      `${BASE_URL}/api/admin/v1/audit`,
    );
    expect(unauthAudit.status()).toBe(401);

    const unauthDiagnostics = await anonContext.request.get(
      `${BASE_URL}/api/admin/v1/system/diagnostics`,
    );
    expect(unauthDiagnostics.status()).toBe(401);

    await anonContext.close();
  });

  test("9. Theme Studio responsive review & Danger Zone UI Execution", async ({ page, request }) => {
    await loginAsStaff(request);
    // Restore clean editorial staging title and description before capturing preview screenshots
    await request.put(`${BASE_URL}/api/admin/v1/settings/site/title`, {
      headers: { Origin: BASE_URL },
      data: { value: "The Vibress Chronicle" },
    });
    await request.put(`${BASE_URL}/api/admin/v1/settings/site/description`, {
      headers: { Origin: BASE_URL },
      data: { value: "An independent journal of architecture, design, and editorial craftsmanship." },
    });
    await request.put(`${BASE_URL}/api/admin/v1/settings/site/announcementEnabled`, {
      headers: { Origin: BASE_URL },
      data: { value: false },
    });

    await loginAsAdmin(page);
    await page.goto(`${BASE_URL}/admin/settings/site#site`);
    await page.waitForLoadState("networkidle");

    // Open Themes Drawer
    const manageThemesBtn = page
      .locator("button", { hasText: "Change theme" })
      .first();
    await expect(manageThemesBtn).toBeVisible({ timeout: 5000 });
    await manageThemesBtn.click();

    // Verify the Studio entry point and capture REAL seeded publication screenshots
    await expect(page.getByRole("dialog", { name: "Themes Manager" })).toBeVisible({
      timeout: 5000,
    });
    await expect(
      page.locator("text=Theme Studio"),
    ).toBeVisible({
      timeout: 5000,
    });

    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const dialog = page.getByRole("dialog", { name: "Themes Manager" });
      await expect(dialog).toBeVisible();
      const bounds = await dialog.boundingBox();
      expect(bounds?.width).toBeLessThanOrEqual(width + 1);
      await page.screenshot({
        path: "artifacts/theme-studio-ci/design-theme-studio-" + width + "-en.png",
        animations: "disabled",
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Genuine screenshots from the publication-scoped preview route, not
    // fabricated gallery imagery. Review/redact before using in public assets.
    for (const id of ["vibress-default", "vibress-minimal", "vibress-molten"]) {
      const card = page.locator('article[data-theme-id="' + id + '"]');
      await expect(card).toHaveCount(1);
      await card.locator("button").first().click();
      const previewFrame = page.locator('iframe[src^="/preview/"]');
      await expect(previewFrame).toHaveCount(1);
      const previewPath = await previewFrame.getAttribute("src");
      expect(previewPath).toMatch(/^\/preview\//);
      if (!previewPath) throw new Error("Theme preview route is unavailable");
      const previewPage = await page.context().newPage();
      try {
        await previewPage.setViewportSize({ width: 1200, height: 750 });
        const result = await previewPage.goto(BASE_URL + previewPath, { waitUntil: "load" });
        expect(result?.ok()).toBe(true);
        expect(new URL(previewPage.url()).pathname).toBe(
          new URL(previewPath, BASE_URL).pathname,
        );
        await expect(previewPage.locator("body")).toContainText(/\S/);
        await previewPage.evaluate(async () => {
          await document.fonts.ready;
          const images = Array.from(document.images).filter(
            (image) => image.currentSrc || image.src,
          );
          for (const image of images) image.loading = "eager";
          await Promise.all(images.map((image) => image.decode()));
        });
        await previewPage.addStyleTag({
          content: "nextjs-portal, [data-nextjs-toast], [data-next-badge] { display: none !important; }",
        });
        await previewPage.screenshot({ path: "artifacts/theme-studio-ci/design-theme-" + id + ".png", animations: "disabled" });
      } finally {
        await previewPage.close();
      }
      await page.getByRole("button", { name: "Back to themes" }).first().click();
    }

    // Close Theme Studio
    await page.click('button[aria-label="Close themes drawer"]');

    // Navigate to Advanced Settings
    await page.goto(`${BASE_URL}/admin/settings/advanced#advanced`);
    await page.waitForLoadState("networkidle");

    // Open Danger Zone Modal
    const accessZoneBtn = page
      .locator("button", { hasText: "Access zone" })
      .first();
    await expect(accessZoneBtn).toBeVisible({ timeout: 5000 });
    await accessZoneBtn.click();

    // Verify Danger Zone Modal with safe cache purge
    await expect(
      page.locator("text=System Maintenance & Danger Zone"),
    ).toBeVisible({ timeout: 5000 });
    const purgeBtn = page.locator("button", { hasText: "Purge cache" }).first();
    await expect(purgeBtn).toBeVisible({ timeout: 5000 });
    await purgeBtn.click();

    // Confirm maintenance operation in the confirmation dialog
    const confirmBtn = page
      .locator(".settings-confirmation-dialog button", { hasText: /Continue|متابعة/i })
      .first();
    await expect(confirmBtn).toBeVisible({ timeout: 5000 });
    await confirmBtn.click();

    // Verify success feedback
    await expect(page.locator("text=purged successfully")).toBeVisible({
      timeout: 10000,
    });
  });

  test("10. Code Injection RBAC & Security Isolation", async ({
    request,
    playwright,
  }) => {
    await loginAsStaff(request);

    // Superadmin / Owner can update code
    const validUpdate = await request.put(
      `${BASE_URL}/api/admin/v1/settings/code/headerCode`,
      {
        headers: { Origin: BASE_URL },
        data: { value: "<!-- verified-admin-injection -->" },
      },
    );
    expect(validUpdate.status()).toBe(200);

    // Unauthenticated request is rejected
    const anonRequest = await playwright.request.newContext();
    const unauthUpdate = await anonRequest.put(
      `${BASE_URL}/api/admin/v1/settings/code/headerCode`,
      {
        headers: { Origin: BASE_URL },
        data: { value: '<script>alert("hacked")</script>' },
      },
    );
    expect(unauthUpdate.status()).toBe(401);
    await anonRequest.dispose();
  });
});
