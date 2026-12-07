# Vibress — Playwright Browser Security Assessment

> **Assessment Type:** Evidence-based Playwright browser security assessment (authorized local pre-launch evaluation)  
> **Scope:** `vibress-monorepo` (`apps/api`, `apps/web`, `apps/admin`, `apps/portal`, `infrastructure/nginx`)  
> **Git Commit:** `6326a37a` (`v1.2.0`)  
> **Assessment Date:** 2026-11-30  
> **Environment:** Local authorized stack via Nginx gateway (`http://localhost:7777` → `web:7778`, `admin:7779`, `api:7780`, `portal:7781`, `worker:7782`), PostgreSQL 16 (`127.0.0.1:5434/vibress`), Redis (`127.0.0.1:6379`), MinIO (`127.0.0.1:9000`), Mailpit (`127.0.0.1:1025`/`8025`), `NODE_ENV=development`  
> **Browser Engines:** Playwright `1.64.0` — Chromium (executed); Firefox & WebKit (blocked: Playwright 1.64.0 expected `firefox-1555` / `webkit-2370`, while host cache held `firefox-1538` / `webkit-2336`)

---

## 1. Executive Summary

An evidence-based browser security assessment was executed against a live local Vibress stack using Playwright with isolated `BrowserContext`s for unauthenticated visitors, members, `author`, `editor`, and `owner` roles.

Overall, **core authentication, session lifecycle, CSRF Origin enforcement, multi-tenant publication isolation, RBAC boundaries, open-redirect defenses, XSS sanitization, and SVG upload controls held firm under live browser testing**. No Critical or High runtime vulnerabilities were discovered in the tested browser surface.

However, **three Medium-severity issues** (one affecting all environments, two specific to non-production/staging configurations), **two Low-severity issues** (dependency advisories and `/api/docs` CSP breakage), and **one Informational** dev-vs-prod header gap were confirmed.

### Production Release Recommendation: **CONDITIONAL GO**

- **Blockers:** None for production *if* deployed with `NODE_ENV=production` behind `infrastructure/nginx/nginx.prod.conf` and `HTTPS` edge TLS.
- **Conditions before launch:**
  1. Add `Cache-Control: private, no-store` to authenticated Staff and Member API responses (`/api/admin/v1/*`, `/api/members/v1/*`).
  2. Upgrade `next` from `<=15.5.28` to `>=15.5.29` (addresses `GHSA-7qx7-33qx-rqx2`, `GHSA-f3mh-rxg3-f5g2`, `GHSA-pc58-hwjq-p385`) and `nx` to `>=23.2.1` (`GHSA-w3vv-58gj-gw77`, `GHSA-hrvq-x7jp-36xv`).
  3. Remove raw reset token disclosure from `POST /api/admin/v1/auth/forgot-password` in non-production (or restrict strictly to test/CI) and restrict CORS reflection in dev/staging.
  4. Re-run the Playwright security regression suite on Firefox and WebKit once matching browser binaries are installed.

---

## 2. Discovered Attack Surface & Architecture

| Surface | Port / Route | Technology | Auth Mechanism | Trust Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **Gateway** | `:7777` (`/`) | Nginx `1.27-alpine` | Pass-through | Public edge proxy (`infrastructure/nginx/nginx.conf`) |
| **Public Web** | `:7778` (`/`, `/posts/:slug`, `/search`) | Next.js `15.5.28` | Optional Member / Site-privacy cookie | Renders SSR HTML, theme templates, comments, analytics |
| **Admin SPA** | `:7779` (`/admin/`) | Vite + React + TanStack Router | `vibress_session` (`HttpOnly`, `SameSite=Lax`) | Staff editorial, settings, users, media, plugin iframe bridge |
| **Member Portal** | `:7781` (`/portal/`) | Vite + React | `vibress_member_session` (`HttpOnly`, `SameSite=Lax`) | Magic-link login, `returnTo` redirect, profile, billing |
| **Core API** | `:7780` (`/api/*`, `/health/*`, `/api/docs`) | Fastify `5.x` + Helmet + CORS + RateLimit | Staff/Member session cookies + `validateOrigin` / `validateMemberOrigin` | Publication-scoped RBAC, uploads, WebSockets |
| **Collab WS** | `/api/admin/v1/posts/:id/collaboration/ws` | `@fastify/websocket` + Yjs | Staff session + Origin + publication check | Real-time post collaboration |

---

## 3. Dependency Security Advisories (`pnpm audit`)

Executed `pnpm audit --audit-level=moderate`:

- **1 High:** `nx` (`>=23.0.0 <23.1.2`, patched `>=23.1.2`) — `GHSA-w3vv-58gj-gw77` (Nx daemon and plugin worker sockets accessible to other local users; dev/build tooling).
- **5 Moderate:**
  - `nx` (`>=23.0.0 <23.2.1`, patched `>=23.2.1`) — `GHSA-hrvq-x7jp-36xv` (Path traversal in `nx migrate package-migrations`).
  - `next` (`<=15.5.28`, patched `>=15.5.29`) in `apps/web` — `GHSA-7qx7-33qx-rqx2` (SVG rejection bypass in image optimizer), `GHSA-f3mh-rxg3-f5g2` (HttpOnly cookie exposure through internal response header on Next.js Edge runtime routes), `GHSA-pc58-hwjq-p385` (Cross-client response injection/disclosure in self-hosted Next.js).
  - `minimatch` (patched `>=11.0.1`) — `GHSA-g3hv-75wg-m249` (ReDoS).

---

## 4. Security Coverage Matrix

| Category | Control / Test Case | Status | Evidence / Result |
| :--- | :--- | :--- | :--- |
| **Auth & Session** | Staff session cookie attributes (`HttpOnly`, `SameSite=Lax`) | **Secure Behavior Verified** | `vibress_session`: `httpOnly=true`, `sameSite=Lax`, `document.cookie=""` (`secure=false` on local HTTP) |
| **Auth & Session** | Session fixation resistance | **Secure Behavior Verified** | Pre-login `vibress_session` replaced with new 64-char token on login |
| **Auth & Session** | Server-side session revocation on logout | **Secure Behavior Verified** | Replaying captured `vibress_session` after Sign Out returned `401` on `/api/admin/v1/auth/me` |
| **Auth & Session** | Member magic-link auth via Mailpit & cookie attributes | **Secure Behavior Verified** | `vibress_member_session`: `httpOnly=true`, `sameSite=Lax`; Member `/api/admin/v1/posts` → `401` |
| **Auth & Session** | Password reset token & enumeration in non-prod | **Runtime Confirmed** | `POST /api/admin/v1/auth/forgot-password` returns `{ token, resetUrl }` when `!isProduction` (Finding **F-BR-03**) |
| **Authorization** | Unauthenticated access to Admin APIs & Collab WS | **Secure Behavior Verified** | `/auth/me`, `/posts`, `/users`, `/settings`, `/members`, `/newsletters`, `/integrations` → `401`; Collab WS → `error` |
| **Authorization** | Horizontal/Vertical IDOR (`author` vs `owner` post) | **Secure Behavior Verified** | `author` on `owner` post: `PATCH` → `404`, `unpublish` → `403`, `DELETE` → `403` |
| **Authorization** | Vertical privilege escalation (`editor` role) | **Secure Behavior Verified** | `editor` `POST /users/invite` (`owner`/`admin`) → `403`; `PUT /settings/code/headCode` → `403`; `PUT /settings/analytics/gaId` → `403` |
| **Authorization** | Tenant isolation (`x-publication-id: pub_beta` spoofing) | **Secure Behavior Verified** | `author` and `editor` both received `403` when spoofing `pub_beta` |
| **Authorization** | Member-to-member IDOR on comments | **Secure Behavior Verified** | Member 2 `PATCH` / `DELETE` on Member 1's comment both returned `403` |
| **Client-Side** | Stored XSS in Post title & Lexical HTML card | **Secure Behavior Verified** | Rendered `/posts/:slug` stripped `onerror`, `<script>`, `javascript:` href; all `window.__xss*` markers `null` |
| **Client-Side** | Reflected/DOM XSS on `/search?q=...` | **Secure Behavior Verified** | Payload rendered safely; `window.__xssSearch=null`, no `[onerror]` in DOM |
| **Client-Side** | Portal `returnTo` open-redirect payloads | **Secure Behavior Verified** | `https://evil.example`, `//evil.example`, `javascript:alert(1)`, `/\evil.example` all rejected (`localStorage` `null`) |
| **Client-Side** | Admin plugin `postMessage` bridge | **Static Confirmed** | `admin-bridge.ts` uses `MessageChannel`, Zod schemas, `bridgeNonce`, `usedIds`, and `window.confirm` for writes |
| **Browser Controls** | CSRF `Origin` validation on mutations | **Secure Behavior Verified** | `POST /api/admin/v1/posts` & `POST /api/admin/v1/auth/logout` with `Origin: https://evil.example` → `403` |
| **Browser Controls** | CORS `Access-Control-Allow-Origin` reflection | **Runtime Confirmed** | In dev (`NODE_ENV!==production`), `Origin: https://evil.example` reflected with `ACAC: true` (Finding **F-BR-02**) |
| **Browser Controls** | Authenticated API `Cache-Control` | **Runtime Confirmed** | `/api/admin/v1/auth/me`, `/users`, `/settings`, `/posts` omit `Cache-Control` (`null`) (Finding **F-BR-01**) |
| **Browser Controls** | Web CSP, HSTS, Permissions-Policy | **Secure Behavior Verified** | Next.js emits per-request nonce `script-src`, `frame-ancestors 'none'`, `Strict-Transport-Security: max-age=300`, `Permissions-Policy` |
| **Browser Controls** | `/api/docs` Swagger UI under Helmet CSP | **Runtime Confirmed** | `/api/docs` blocked by Helmet `script-src 'self'` (3 CSP console errors, `#swagger-ui` empty) (Finding **F-BR-05**) |
| **Browser Controls** | Firefox & WebKit cross-browser checks | **Blocked** | Missing Playwright `firefox-1555` / `webkit-2370` binaries in local cache |
| **Info Disclosure** | Client bundle secrets, source maps, error traces | **Secure Behavior Verified** | No live keys/env dumps in DOM; `/_next/static/chunks/main-app.js.map` → `404`; malformed JSON → structured `400` without stack trace |
| **File Uploads** | Executable SVG & HTML upload handling | **Runtime Confirmed** (Secure) | `<script>` SVG → `422`; `.html` → `422`; passive `.svg` → `201` and served with `Content-Disposition: attachment` + `CSP: sandbox; default-src 'none'` |

---

## 5. Confirmed Findings

### F-BR-01 — Missing `Cache-Control: no-store` on Core Authenticated API Responses (Medium)
- **Status:** Runtime Confirmed
- **Affected Endpoints:** `/api/admin/v1/auth/me`, `/api/admin/v1/users`, `/api/admin/v1/settings`, `/api/admin/v1/posts` (and general Fastify JSON routes not explicitly setting `Cache-Control`).
- **Expected Behavior:** Authenticated responses containing user profiles, staff directories, settings, and draft content should emit `Cache-Control: private, no-store` to prevent shared proxy or browser disk caching.
- **Actual Behavior (Playwright):** All four endpoints returned HTTP `200` with `cache-control: null` and `pragma: null`.
- **Root Cause:** `Cache-Control: private, no-store` is set per-route on extension, media, and theme endpoints, rather than globally in an API `onSend` hook for `/api/admin/v1/*` and `/api/members/v1/*` (`apps/api/src/main.ts`).
- **Remediation:** Add a Fastify `onSend` hook in `apps/api/src/main.ts` that sets `Cache-Control: private, no-store` on all `/api/admin/` and `/api/members/` responses unless a more restrictive header is already present.

### F-BR-02 — Permissive CORS Reflection with Credentials in Non-Production (Medium — Non-Prod)
- **Status:** Runtime Confirmed + Static Confirmed
- **Affected Component:** `packages/config/src/index.ts#L298`, `apps/api/src/main.ts#L207-L210`
- **Expected Behavior:** Cross-origin requests with credentials should only be allowed from explicitly configured origins, even in local/staging environments.
- **Actual Behavior (Playwright):** Sending `Origin: https://evil.example` to `GET /api/admin/v1/auth/me` returned `200 OK` with `access-control-allow-origin: https://evil.example` and `access-control-allow-credentials: true`. `OPTIONS` preflight returned `204` with the reflected origin.
- **Root Cause:** `packages/config/src/index.ts` line 298 sets `origin: isProduction ? productionCorsOrigins : true`. When `NODE_ENV !== "production"`, `@fastify/cors` reflects any `Origin` header. (In `isProduction`, `productionCorsOrigins` is enforced.)
- **Remediation:** Replace `true` with `staffAllowedOrigins` / `memberAllowedOrigins` (or configured localhost/staging origins) in non-production.

### F-BR-03 — Password Reset Token & Account Enumeration in Non-Production `forgot-password` (Medium — Non-Prod)
- **Status:** Runtime Confirmed + Static Confirmed
- **Affected Endpoint:** `POST /api/admin/v1/auth/forgot-password` (`apps/api/src/routes/auth.ts#L440-L444`)
- **Expected Behavior:** Password reset requests should return an identical generic response regardless of whether the email exists, and deliver reset tokens exclusively out-of-band (email/Mailpit).
- **Actual Behavior (Playwright):** For `owner@example.com`, the HTTP `200` response body included `"token":"<64-hex>"` and `"resetUrl":"http://localhost:7777/reset-password?token=..."`, whereas `definitely-not-a-user-999@example.com` omitted both fields.
- **Root Cause:** Line 443 of `apps/api/src/routes/auth.ts` includes `...(config.isProduction ? {} : { token: rawToken, resetUrl })`. Any staging or preview deployment running with `NODE_ENV !== "production"` exposes unauthenticated account takeover.
- **Remediation:** Remove the inline `token` and `resetUrl` fields from the HTTP response (Mailpit is already available in dev/CI for email retrieval).

### F-BR-04 — Known Vulnerabilities in `next` and `nx` Dependencies (Low)
- **Status:** Runtime Confirmed (`pnpm audit`)
- **Affected Packages:** `next` (`<=15.5.28` in `apps/web`), `nx` (`<23.2.1` devDependency), `minimatch`.
- **Remediation:** Upgrade `next` to `>=15.5.29` and `nx` to `>=23.2.1` via `pnpm update`.

### F-BR-05 — `/api/docs` Swagger UI Blocked by API Helmet CSP (Low / Operational)
- **Status:** Runtime Confirmed
- **Affected Endpoint:** `GET /api/docs` (`apps/api/src/routes/docs.ts#L84-L105`)
- **Actual Behavior (Playwright):** Fastify Helmet's global CSP (`default-src 'none'; script-src 'self'`) blocks the external `unpkg.com` script/CSS and inline `<script>`, resulting in 3 CSP console errors and an empty `#swagger-ui` container.
- **Remediation:** Either gate `/api/docs` behind auth/non-prod or bundle Swagger UI assets locally with a route-specific CSP nonce.

### F-BR-06 — Dev-Only Missing Security Headers on Vite SPAs (Informational)
- **Status:** Runtime Confirmed
- **Observation:** In dev mode (`:7779`, `:7781`), Vite serves `/admin/` and `/portal/` without CSP, `X-Frame-Options`, `X-Content-Type-Options`, or `Referrer-Policy`. Production Nginx (`infrastructure/nginx/nginx.prod.conf`) adds `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security: max-age=300`, and `Permissions-Policy`.

---

## 6. Regression Tests & Artifacts

- **Playwright Security Regression Suite:** [tests/e2e/security-regression.test.ts](file:///Users/abdullahzaher/vibress/tests/e2e/security-regression.test.ts)
- **Execution Command:** `PLAYWRIGHT_SKIP_WEBSERVER=1 npx playwright test tests/e2e/security-regression.test.ts`
- **Sanitized Evidence Policy:** No raw session cookies, credentials, or unredacted traces were committed.

---

## 7. Untested Areas & Residual Risks

1. **Firefox & WebKit execution:** Blocked locally due to Playwright browser binary version mismatch (`firefox-1555` / `webkit-2370` not installed).
2. **Production Docker / TLS Edge:** Assessed against local dev gateway (`nginx.conf`) rather than `compose.prod.yml` (`nginx.prod.conf`) with live HTTPS/HSTS.
3. **Stripe Live Webhooks & External OAuth:** Excluded per authorized scope (no third-party service testing).
