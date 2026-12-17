import { expect, test } from "@playwright/test";
import axe from "axe-core";

// Exercise the built Admin application against the authenticated API and disposable PG16.
// Automated accessibility checks verify landmarks/labels/keyboard only, not complete WCAG 2.2 AA conformance.
const BASE = process.env.VIBRESS_VISUAL_E2E_ORIGIN ?? "http://localhost:7777";
const path = "/api/platform/v1/visual-builder/apps/crm-app";
// The browser flag selects an assertion, never changes the server configuration.
// Use enabled mode only against a separately authorized disposable fixture.
const enabled = process.env.VIBRESS_VISUAL_E2E_EXPECT_ENABLED === "1";
const enabledEmail = process.env.VIBRESS_VISUAL_E2E_EMAIL;
const enabledPassword = process.env.VIBRESS_VISUAL_E2E_PASSWORD;

const disposable = process.env.VIBRESS_VISUAL_E2E_CONFIRM === "disposable-loopback" &&
  /^https?:\/\/(localhost|127\.0\.0\.1):[0-9]{1,5}$/.test(BASE);
if (enabled && (!disposable || !enabledEmail || !enabledPassword)) {
  throw new Error("Enabled Visual Builder E2E requires an explicitly confirmed disposable loopback fixture and fixture credentials");
}
// TLS identity is verified by the operator before this self-signed fixture test.
test.use({ ignoreHTTPSErrors: disposable && BASE.startsWith("https:") });

if (!enabled) {
  test("Visual Builder API is not registered on the default stack", async ({ request }) => {
    const read = await request.get(`${BASE}${path}`);
    const write = await request.put(`${BASE}${path}`, { data: {} });
    for (const result of [read, write]) {
      expect(result.status()).toBe(404);
      expect(await result.json()).toMatchObject({ statusCode: 404, error: "Not Found" });
    }
  });
} else test("authenticated Admin Visual Builder: load, edit, save, reload persistence, conflict recovery, auth denial, RTL, keyboard, IME, preview", async ({
  page,
  request,
}) => {
  const unauthGet = await request.get(`${BASE}${path}`);
  expect(unauthGet.status()).toBe(401);
  const unauthPut = await request.put(`${BASE}${path}`, {
    data: { expectedEpoch: 0, ir: { irVersion: 1, studioDocumentVersion: 1, appId: "crm-app", forms: [], pages: [] } },
  });
  expect(unauthPut.status()).toBe(401);

  // 2. Authenticate via Admin UI
  await page.goto(`${BASE}/admin/`);
  const email = page.locator("#email");
  await expect(email.or(page.locator("#admin-main")).first()).toBeVisible({ timeout: 15000 });
  if (await email.isVisible()) {
    if (!enabledEmail || !enabledPassword) throw new Error("Missing fixture credentials");
    await email.fill(enabledEmail);
    await page.locator("#password").fill(enabledPassword);
    await page.locator('button[type="submit"]').click();
    await expect(email).toHaveCount(0, { timeout: 15000 });
  }
  await expect(page.locator("#admin-main")).toBeVisible();

  // 3. Open Visual Builder workspace
  await page.goto(`${BASE}/admin/visual-builder`);
  const workspace = page.getByTestId("visual-builder-workspace");
  await expect(workspace).toBeVisible();
  await expect(page.getByTestId("visual-builder-loading")).toHaveCount(0, { timeout: 10000 });

  // Capture current epoch before editing
  const epochTextBefore = (await page.getByTestId("visual-builder-epoch").textContent()) ?? "";
  const epochBefore = Number(epochTextBefore.match(/(\d+)/)?.[1] ?? "0");

  // 4. Toggle Arabic/RTL via keyboard (ensure we end in RTL regardless of prior persisted state)
  const toggle = workspace.getByRole("button", { name: "Toggle RTL Locale" });
  if ((await workspace.getAttribute("dir")) === "rtl") {
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(workspace).toHaveAttribute("dir", "ltr");
  }
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(workspace).toHaveAttribute("dir", "rtl");
  await expect(workspace.getByRole("heading", { name: "منشئ التطبيقات المرئي" })).toBeVisible();

  // 5. IME composition & table filter
  const filter = workspace.getByRole("searchbox", { name: "Filter Contacts" });
  await filter.dispatchEvent("compositionstart");
  await expect(filter).toHaveAttribute("data-composing", "true");
  await filter.fill("ليلى");
  await expect(filter).toHaveValue("ليلى");
  await filter.dispatchEvent("compositionend", { data: "ليلى" });
  await expect(filter).toHaveAttribute("data-composing", "false");
  await filter.fill("Layla");
  await expect(workspace.getByRole("row")).toHaveCount(1);
  await expect(workspace.getByText("Layla Hassan")).toBeVisible();

  // 6. Isolated iframe preview & export
  await expect(workspace.locator('iframe[title="Isolated App Preview"]')).toHaveAttribute("sandbox", "allow-scripts");
  await workspace.getByRole("button", { name: /Export Visual IR|تصدير النموذج المرئي/ }).click();
  await expect(workspace.getByTestId("exported-ir")).toContainText('"dir": "rtl"');

  // 7. Save to PG16 and verify epoch increments
  await page.getByTestId("visual-builder-save").click();
  await expect(page.getByTestId("visual-builder-status")).toBeVisible({ timeout: 10000 });
  const expectedNewEpoch = epochBefore + 1;
  await expect(page.getByTestId("visual-builder-epoch")).toContainText(String(expectedNewEpoch));

  // 8. Reload page and verify durable persistence from PG16
  await page.reload();
  await expect(page.getByTestId("visual-builder-workspace")).toBeVisible();
  await expect(page.getByTestId("visual-builder-loading")).toHaveCount(0, { timeout: 10000 });
  await expect(page.getByTestId("visual-builder-workspace")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("visual-builder-epoch")).toContainText(String(expectedNewEpoch));

  // 9. Concurrent edit conflict: advance epoch via authenticated browser context, then save stale UI state
  const concurrentRes = await page.evaluate(async (expectedEpoch) => {
    const getRes = await fetch("/api/platform/v1/visual-builder/apps/crm-app", { credentials: "include" });
    const current = await getRes.json();
    const putRes = await fetch("/api/platform/v1/visual-builder/apps/crm-app", {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedEpoch, ir: current.ir_json }),
    });
    return putRes.status;
  }, expectedNewEpoch);
  expect(concurrentRes).toBe(200);

  // Stale UI save must hit 409 CONFLICT_RECOVERABLE and offer reload
  await page.getByTestId("visual-builder-save").click();
  const conflictAlert = page.getByTestId("visual-builder-error");
  await expect(conflictAlert).toBeVisible({ timeout: 10000 });
  const reloadBtn = page.getByTestId("visual-builder-reload-latest");
  await expect(reloadBtn).toBeVisible();
  await reloadBtn.click();
  await expect(page.getByTestId("visual-builder-epoch")).toContainText(String(expectedNewEpoch + 1));

  const race = await page.evaluate(async (endpoint) => {
    const current = await (await fetch(endpoint)).json();
    const body = JSON.stringify({ expectedEpoch: current.epoch, ir: current.ir_json });
    return Promise.all([0, 1].map(async () => (await fetch(endpoint, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body,
    })).status));
  }, path);
  expect(race.sort()).toEqual([200, 409]);
  await page.reload();
  await expect(page.getByTestId("visual-builder-epoch")).toContainText(String(expectedNewEpoch + 2));
  await page.evaluate(axe.source);
  const accessibility = await page.evaluate(async () => {
    const browserAxe = (window as Window & { axe: Pick<typeof axe, "run"> }).axe;
    const result = await browserAxe.run('[data-testid="visual-builder-workspace"]', {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return { violations: result.violations.map(({ id, impact }) => ({ id, impact })), incomplete: result.incomplete.map(({ id }) => id) };
  });
  await test.info().attach("visual-workspace-axe", { body: JSON.stringify(accessibility), contentType: "application/json" });
  expect(accessibility.violations.filter(({ impact }) => impact === "critical" || impact === "serious")).toEqual([]);
});
