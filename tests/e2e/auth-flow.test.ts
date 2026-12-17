import { test, expect } from "@playwright/test";

test.describe("Admin Identity & Authorization E2E Flow", () => {
  test("Complete login, session, protected route and logout flow", async ({
    page,
  }) => {
    // 1. Visit /admin while logged out
    await page.goto("http://localhost:7777/admin");

    // Should redirect to /admin/login
    await page.waitForURL("**/admin/login**");
    await expect(page.locator("h1")).toContainText("Vibress");

    // 2. Fill login form
    await page.fill("#email", "owner@example.com");
    await page.fill("#password", "OwnerPass123!");
    await page.click('button[type="submit"]');

    // 3. Successful login should navigate to /admin
    await page.waitForURL("**/admin");
    await expect(page.locator("body")).toContainText("owner@example.com");
    await expect(
      page.getByRole("button", { name: "Posts", exact: true }),
    ).toBeVisible();

    // 4. Click Logout
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("button", { name: /^sign out$/i }).click();

    // Should redirect back to /admin/login
    await page.waitForURL("**/admin/login**");

    // 5. Protected route is inaccessible again
    await page.goto("http://localhost:7777/admin");
    await page.waitForURL("**/admin/login**");
  });
});

test("Open Press brand: favicon, real admin theme, responsive layout and RTL", async ({ page }) => {
  test.setTimeout(90_000);
  const markSelector = "svg.vibress-brand-mark";
  const html = page.locator("html");
  const capture = (name: string) => page.screenshot({
    path: `artifacts/brand-review/design-open-press-${name}.png`,
    animations: "disabled",
  });
  const assertFits = async () => {
    expect(await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth
    )).toBeLessThanOrEqual(1);
  };

  // Start in a fresh browser context with an explicit English UI preference.
  await page.addInitScript(() => {
    if (!localStorage.getItem("vibress-admin-ui-locale")) {
      localStorage.setItem("vibress-admin-ui-locale", "en");
    }
  });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("http://localhost:7777/admin");
  await page.waitForURL("**/admin/login**");
  const loginMark = page.locator(markSelector);
  await expect(loginMark).toBeVisible();
  await expect(loginMark).toHaveAttribute("aria-hidden", "true");
  await expect(loginMark).toHaveAttribute("viewBox", "0 0 64 64");
  await expect(loginMark.locator("path")).toHaveCount(2);
  const geometry = await loginMark.locator("path").evaluateAll(paths => paths.map(path => path.getAttribute("d")));
  await assertFits();
  await capture("login-320");

  const faviconLink = page.locator('link[rel="icon"]');
  await expect(faviconLink).toHaveAttribute("href", "/admin/favicon.svg");
  const favicon = await page.request.get(new URL((await faviconLink.getAttribute("href"))!, page.url()).href);
  expect(favicon.ok()).toBe(true);
  expect(favicon.headers()["content-type"]).toContain("image/svg+xml");
  const svg = await favicon.text();
  for (const path of geometry) expect(svg).toContain(path);
  expect(svg).toContain("prefers-color-scheme:dark");

  await page.fill("#email", "owner@example.com");
  await page.fill("#password", "OwnerPass123!");
  await page.click('button[type="submit"]');
  await page.waitForURL("**/admin");
  await page.setViewportSize({ width: 1440, height: 900 });
  const sidebarMark = page.locator("aside").locator(markSelector);
  await expect(sidebarMark).toBeVisible();
  const themeToggle = page.locator("aside").getByRole("button", { name: /toggle theme/i });
  await expect(themeToggle).toBeVisible();
  if (await html.evaluate(node => node.classList.contains("dark"))) {
    await themeToggle.click();
  }
  await expect(html).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/);
  await expect(sidebarMark.locator("path").nth(0)).toHaveCSS("fill", "rgb(9, 10, 15)");
  await expect(sidebarMark.locator("path").nth(1)).toHaveCSS("fill", "rgb(8, 123, 244)");
  await assertFits();
  await capture("desktop-light-1440");

  // The OS remains light: the mark must follow the application's own toggle.
  await themeToggle.click();
  await expect(html).toHaveClass(/(?:^|\s)dark(?:\s|$)/);
  await expect(sidebarMark.locator("path").nth(0)).toHaveCSS("fill", "rgb(255, 255, 255)");
  await expect(sidebarMark.locator("path").nth(1)).toHaveCSS("fill", "rgb(84, 169, 255)");
  await capture("desktop-dark-1440");

  for (const width of [768, 430, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await assertFits();
    if (width >= 768) {
      await expect(sidebarMark).toBeVisible();
    } else {
      const mobileMark = page.locator("header").locator(markSelector);
      if (width >= 400) await expect(mobileMark).toBeVisible();
      else await expect(mobileMark).toBeHidden();
    }
  }

  await page.setViewportSize({ width: 430, height: 844 });
  await page.getByRole("button", { name: "Switch interface language" }).click();
  await expect(html).toHaveAttribute("dir", "rtl");
  const rtlMark = page.locator("header").locator(markSelector);
  await expect(rtlMark).toBeVisible();
  expect(await rtlMark.locator("path").evaluateAll(paths => paths.map(path => path.getAttribute("d")))).toEqual(geometry);
  await expect(rtlMark).toHaveCSS("transform", "none");
  await assertFits();
  await capture("mobile-rtl-dark-430");

  await page.setViewportSize({ width: 320, height: 844 });
  await page.locator("header button").first().click();
  const drawer = page.getByRole("dialog", { name: /قائمة التنقل|navigation menu/i });
  await expect(drawer).toBeVisible();
  const drawerMark = drawer.locator(markSelector);
  await expect(drawerMark).toBeVisible();
  expect(await drawerMark.locator("path").evaluateAll(paths => paths.map(path => path.getAttribute("d")))).toEqual(geometry);
  await expect(drawerMark).toHaveCSS("transform", "none");
  await assertFits();
  await capture("drawer-rtl-dark-320");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
});
