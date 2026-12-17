import { chromium } from "@playwright/test";
import axe from "axe-core";
import assert from "node:assert/strict";

const origin = process.env.READINESS_ORIGIN ?? "https://localhost:18443";
assert.match(origin, /^https:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}$/);
const browser = await chromium.launch();
const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
let serious = false;
async function inspect(page, surface, viewport) {
  await page.evaluate(axe.source);
  const report = await page.evaluate(async (runTags) => {
    const results = await window.axe.run({ runOnly: { type: "tag", values: runTags } });
    return {
      violations: results.violations.map(({ id, impact, nodes }) => ({
        id, impact, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
      })),
      incomplete: results.incomplete.map(({ id }) => id),
    };
  }, tags);
  console.log(JSON.stringify({ surface, viewport, ...report }));
  serious ||= report.violations.some(({ impact }) => ["serious", "critical"].includes(impact));
}
try {
  for (const width of [320, 390, 1280]) {
    // Only for the isolated fixture's self-signed certificate. The operator
    // separately verifies TLS and the server certificate before running this.
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 844 } });
    try {
      const page = await context.newPage();
      const missingAssets = [];
      page.on("response", (result) => {
        const url = new URL(result.url());
        if (url.origin === origin && url.pathname.startsWith("/_next/static/") && !result.ok()) missingAssets.push(`${result.status()} ${url.pathname}`);
      });
      await page.goto(origin, { waitUntil: "networkidle" });
      assert.equal(await page.locator("main").count(), 1);
      assert.deepEqual(missingAssets, [], "Compiled Web assets must be served by the production image");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "Web must not cause horizontal page scrolling");
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement?.matches("a,button,input")), true);
      await inspect(page, "public-home", width);
      await page.addInitScript(() => localStorage.setItem("vibress-admin-ui-locale", "ar"));
      await page.goto(`${origin}/admin/`);
      await page.locator("#email").waitFor();
      assert.equal(await page.locator("html").getAttribute("lang"), "ar");
      assert.equal(await page.locator("html").getAttribute("dir"), "rtl");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.keyboard.press("Tab");
      assert.equal(await page.locator("#email").evaluate((node) => node === document.activeElement), true);
      await inspect(page, "admin-arabic-sign-in", width);
    } finally {
      await context.close();
    }
  }
  if (serious) process.exitCode = 1;
} finally {
  await browser.close();
}
