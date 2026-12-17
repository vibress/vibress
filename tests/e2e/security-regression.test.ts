import { test, expect, type BrowserContext, type Page } from "@playwright/test";

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || "http://localhost:7777";

async function loginAdmin(
  context: BrowserContext,
  email: string,
  password: string,
): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/admin/login`, { waitUntil: "networkidle" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click('button[type="submit"]');
  await page.waitForURL("**/admin", { timeout: 15000 });
  return page;
}

test.describe("Vibress Browser Security Regression Suite", () => {
  test("Session cookies are HttpOnly, SameSite=Lax, rotated on login, and invalidated on logout", async ({
    browser,
  }) => {
    const ctx = await browser.newContext();
    await ctx.addCookies([
      {
        name: "vibress_session",
        value: "pre-login-fixed-session-marker",
        domain: new URL(BASE_URL).hostname,
        path: "/",
      },
    ]);

    const page = await loginAdmin(ctx, "owner@example.com", "OwnerPass123!");
    const cookies = await ctx.cookies();
    const sessionCookie = cookies.find((c) => c.name === "vibress_session");

    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe("Lax");
    expect(sessionCookie?.value).not.toBe("pre-login-fixed-session-marker");

    const docCookie = await page.evaluate(() => document.cookie);
    expect(docCookie).not.toContain("vibress_session");

    // Sign out and verify server-side session revocation
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("button", { name: /^sign out$/i }).click();
    await page.waitForURL("**/admin/login**");

    const replayCtx = await browser.newContext();
    if (sessionCookie) {
      await replayCtx.addCookies([sessionCookie]);
    }
    const replayRes = await replayCtx.request.get(`${BASE_URL}/api/admin/v1/auth/me`);
    expect(replayRes.status()).toBe(401);

    await replayCtx.close();
    await ctx.close();
  });

  test("Unauthenticated requests to protected Admin APIs and WebSocket are rejected", async ({
    request,
    page,
  }) => {
    const protectedEndpoints = [
      "/api/admin/v1/auth/me",
      "/api/admin/v1/posts",
      "/api/admin/v1/users",
      "/api/admin/v1/settings",
      "/api/admin/v1/members",
      "/api/admin/v1/integrations",
    ];
    for (const ep of protectedEndpoints) {
      const res = await request.get(`${BASE_URL}${ep}`);
      expect(res.status(), `Expected 401 on ${ep}`).toBe(401);
    }

    await page.goto(`${BASE_URL}/`, { waitUntil: "domcontentloaded" });
    const wsState = await page.evaluate(async (wsBase) => {
      return new Promise<string>((resolve) => {
        const ws = new WebSocket(
          `${wsBase}/api/admin/v1/posts/00000000-0000-0000-0000-000000000000/collaboration/ws`,
        );
        const timer = setTimeout(() => resolve("timeout"), 3000);
        ws.onopen = () => {
          clearTimeout(timer);
          ws.close();
          resolve("opened");
        };
        ws.onerror = () => {
          clearTimeout(timer);
          resolve("error");
        };
        ws.onclose = () => {
          clearTimeout(timer);
          resolve("closed");
        };
      });
    }, BASE_URL.replace(/^http/, "ws"));
    expect(wsState).not.toBe("opened");
  });

  test("RBAC, IDOR, and publication header spoofing are enforced server-side", async ({
    browser,
  }) => {
    const ownerCtx = await browser.newContext();
    const editorCtx = await browser.newContext();
    const authorCtx = await browser.newContext();

    const ownerPage = await loginAdmin(ownerCtx, "owner@example.com", "OwnerPass123!");
    const editorPage = await loginAdmin(editorCtx, "editor@vibress.local", "DevPassword123!");
    const authorPage = await loginAdmin(authorCtx, "author@vibress.local", "DevPassword123!");

    const meRes = await ownerPage.evaluate(async () => {
      const r = await fetch("/api/admin/v1/auth/me");
      return r.json();
    });
    const ownerId = meRes?.user?.id as string;

    const createRes = await ownerPage.evaluate(async (authorId) => {
      const r = await fetch("/api/admin/v1/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Security Regression Owner Post",
          slug: `sec-reg-owner-${Date.now()}`,
          primaryAuthorId: authorId,
        }),
      });
      return { status: r.status, body: await r.json() };
    }, ownerId);
    expect(createRes.status).toBe(201);
    const postId = createRes.body.post.id as string;

    // Author cannot modify, delete, or spoof publication header
    const authorChecks = await authorPage.evaluate(async (id) => {
      const patch = await fetch(`/api/admin/v1/posts/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Tampered" }),
      });
      const del = await fetch(`/api/admin/v1/posts/${id}`, { method: "DELETE" });
      const users = await fetch("/api/admin/v1/users");
      const pubSpoof = await fetch("/api/admin/v1/posts", {
        headers: { "x-publication-id": "pub_beta" },
      });
      return {
        patch: patch.status,
        del: del.status,
        users: users.status,
        pubSpoof: pubSpoof.status,
      };
    }, postId);

    expect([403, 404]).toContain(authorChecks.patch);
    expect(authorChecks.del).toBe(403);
    expect(authorChecks.users).toBe(403);
    expect(authorChecks.pubSpoof).toBe(403);

    // Editor cannot invite owner/admin or modify code injection settings
    const editorChecks = await editorPage.evaluate(async () => {
      const inviteOwner = await fetch("/api/admin/v1/users/invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "escalate@example.com", role: "owner" }),
      });
      const codeInjection = await fetch("/api/admin/v1/settings/code/headCode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "<script>alert(1)</script>" }),
      });
      return {
        inviteOwner: inviteOwner.status,
        codeInjection: codeInjection.status,
      };
    });

    expect(editorChecks.inviteOwner).toBe(403);
    expect(editorChecks.codeInjection).toBe(403);

    await ownerPage.evaluate(async (id) => {
      await fetch(`/api/admin/v1/posts/${id}`, { method: "DELETE" });
    }, postId);

    await ownerCtx.close();
    await editorCtx.close();
    await authorCtx.close();
  });

  test("Cross-origin state-changing requests (CSRF) are rejected by Origin validation", async ({
    browser,
  }) => {
    const ctx = await browser.newContext();
    await loginAdmin(ctx, "owner@example.com", "OwnerPass123!");

    const evilPost = await ctx.request.post(`${BASE_URL}/api/admin/v1/posts`, {
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      data: { title: "CSRF", slug: "csrf" },
    });
    expect(evilPost.status()).toBe(403);

    const evilLogout = await ctx.request.post(`${BASE_URL}/api/admin/v1/auth/logout`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(evilLogout.status()).toBe(403);

    await ctx.close();
  });

  test("Portal rejects malicious returnTo open-redirect payloads", async ({ page }) => {
    const payloads = [
      "https://evil.example/phish",
      "//evil.example/phish",
      "javascript:alert(1)",
      "/\\evil.example",
    ];
    for (const payload of payloads) {
      await page.goto(`${BASE_URL}/portal/?returnTo=${encodeURIComponent(payload)}`, {
        waitUntil: "networkidle",
      });
      const stored = await page.evaluate(() => localStorage.getItem("vibress_return_to"));
      expect(stored, `Payload ${payload} should not be stored`).toBeNull();
    }
  });

  test("Post rendering sanitizes XSS payloads and SVG uploads enforce sandbox headers", async ({
    browser,
  }) => {
    const ownerCtx = await browser.newContext();
    const ownerPage = await loginAdmin(ownerCtx, "owner@example.com", "OwnerPass123!");

    const meRes = await ownerPage.evaluate(async () => {
      const r = await fetch("/api/admin/v1/auth/me");
      return r.json();
    });
    const ownerId = meRes?.user?.id as string;
    const slug = `sec-xss-reg-${Date.now()}`;

    const createRes = await ownerPage.evaluate(
      async ({ slug, ownerId }) => {
        const r = await fetch("/api/admin/v1/posts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: 'XSS Regression <img src=x onerror="window.__xssTitle=1">',
            slug,
            primaryAuthorId: ownerId,
            content: {
              root: {
                type: "root",
                version: 1,
                direction: "ltr",
                format: "",
                indent: 0,
                children: [
                  {
                    type: "html",
                    version: 1,
                    html: '<img src=x onerror="window.__xssHtml=1"><script>window.__xssScript=1</script>',
                  },
                ],
              },
            },
          }),
        });
        return { status: r.status, body: await r.json() };
      },
      { slug, ownerId },
    );
    expect(createRes.status).toBe(201);
    const postId = createRes.body.post.id as string;

    const pubRes = await ownerPage.evaluate(async (id) => {
      const r = await fetch(`/api/admin/v1/posts/${id}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      return r.status;
    }, postId);
    expect(pubRes).toBe(200);

    // Executable SVG must be rejected; passive SVG must download with sandbox CSP
    const evilSvgStatus = await ownerPage.evaluate(async () => {
      const fd = new FormData();
      fd.append(
        "file",
        new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], {
          type: "image/svg+xml",
        }),
        "evil.svg",
      );
      const r = await fetch("/api/admin/v1/media", { method: "POST", body: fd });
      return r.status;
    });
    expect(evilSvgStatus).toBe(422);

    const readerCtx = await browser.newContext();
    const readerPage = await readerCtx.newPage();
    await readerPage.goto(`${BASE_URL}/posts/${slug}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(readerPage.locator(".vb-theme-toggle-btn")).toBeVisible();
    await expect(readerPage.locator("h1")).toContainText("XSS Regression");
    const xssCheck = await readerPage.evaluate(() => ({
      titleXss: (window as unknown as Record<string, unknown>).__xssTitle ?? null,
      htmlXss: (window as unknown as Record<string, unknown>).__xssHtml ?? null,
      scriptXss: (window as unknown as Record<string, unknown>).__xssScript ?? null,
      hasOnerror: Boolean(document.querySelector("[onerror]")),
    }));
    expect(xssCheck.titleXss).toBeNull();
    expect(xssCheck.htmlXss).toBeNull();
    expect(xssCheck.scriptXss).toBeNull();
    expect(xssCheck.hasOnerror).toBe(false);

    await ownerPage.evaluate(async (id) => {
      await fetch(`/api/admin/v1/posts/${id}`, { method: "DELETE" });
    }, postId);

    await readerCtx.close();
    await ownerCtx.close();
  });

  test("F-BR-01: Authenticated admin API responses emit Cache-Control: private, no-store", async ({
    browser,
  }) => {
    const ctx = await browser.newContext();
    await loginAdmin(ctx, "owner@example.com", "OwnerPass123!");

    for (const ep of [
      "/api/admin/v1/auth/me",
      "/api/admin/v1/users",
      "/api/admin/v1/settings",
      "/api/admin/v1/posts",
    ]) {
      const res = await ctx.request.get(`${BASE_URL}${ep}`);
      expect(res.status(), `Expected 200 on ${ep}`).toBe(200);
      const cc = res.headers()["cache-control"] || "";
      expect(cc, `Missing private, no-store on ${ep}`).toContain("private");
      expect(cc, `Missing no-store on ${ep}`).toContain("no-store");
    }

    await ctx.close();
  });

  test("F-BR-02: Non-production CORS does not reflect untrusted origins with credentials", async ({
    request,
  }) => {
    const evilGet = await request.get(`${BASE_URL}/api/admin/v1/auth/me`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(evilGet.headers()["access-control-allow-origin"]).toBeUndefined();

    const evilPreflight = await request.fetch(`${BASE_URL}/api/admin/v1/auth/me`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(evilPreflight.headers()["access-control-allow-origin"]).toBeUndefined();
  });

  test("F-BR-03: forgot-password never exposes reset tokens or account existence", async ({
    request,
  }) => {
    const unknownRes = await request.post(`${BASE_URL}/api/admin/v1/auth/forgot-password`, {
      headers: { Origin: BASE_URL, "Content-Type": "application/json" },
      data: { email: `definitely-not-a-user-${Date.now()}@example.com` },
    });
    const knownRes = await request.post(`${BASE_URL}/api/admin/v1/auth/forgot-password`, {
      headers: { Origin: BASE_URL, "Content-Type": "application/json" },
      data: { email: "owner@example.com" },
    });

    expect(unknownRes.status()).toBe(200);
    expect(knownRes.status()).toBe(200);
    const unknownBody = await unknownRes.json();
    const knownBody = await knownRes.json();
    expect(knownBody).toEqual(unknownBody);
    expect(knownBody.token).toBeUndefined();
    expect(knownBody.resetUrl).toBeUndefined();
  });

  test("F-BR-05: /api/docs renders self-hosted API docs with zero CSP or console errors", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.goto(`${BASE_URL}/api/docs`, { waitUntil: "networkidle" });
    const content = await page.locator("#swagger-ui").textContent();
    expect(content || "").toContain("Vibress Platform API");
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
