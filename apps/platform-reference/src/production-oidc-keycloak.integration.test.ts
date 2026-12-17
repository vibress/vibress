// @vitest-environment node
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { Client } from "pg";
import { asApplicationId, asInstallationId, asTenantId } from "@vibress/platform-kernel";
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertSafePlatformMembershipReaderRole,
  assertSafePlatformOidcIdentityReaderRole,
  PlatformInstallationTenantResolver,
  PlatformMembershipResolver,
  PlatformOidcPrincipalResolver,
  provisionPlatformOidcIdentityReaderRole,
} from "@vibress/database";
import { ProductionOidcAuthenticationAdapter } from "./production-oidc-authentication-adapter";
import { OidcPrincipalVerifier } from "./oidc-principal-verifier";
import { OidcProviderClient } from "./oidc-provider-client";

const issuer = process.env.VIBRESS_OIDC_KEYCLOAK_ISSUER;
const keycloakContainer = process.env.VIBRESS_OIDC_KEYCLOAK_CONTAINER;
const keycloakAdminUser = process.env.VIBRESS_OIDC_KEYCLOAK_ADMIN_USER;
const keycloakAdminPassword = process.env.VIBRESS_OIDC_KEYCLOAK_ADMIN_PASSWORD;
const clientId = process.env.VIBRESS_OIDC_CLIENT_ID;
const clientSecret = process.env.VIBRESS_OIDC_CLIENT_SECRET;
const userName = process.env.VIBRESS_OIDC_USER;
const userPassword = process.env.VIBRESS_OIDC_USER_PASSWORD;
const pgUrl = process.env.VIBRESS_DISPOSABLE_PG16_URL;
const enabled = process.env.VIBRESS_DISPOSABLE_ONLY === "true" && !!issuer && !!keycloakContainer && !!keycloakAdminUser &&
  !!keycloakAdminPassword && !!clientId && !!clientSecret && !!userName && !!userPassword && !!pgUrl;
const suite = enabled ? describe : describe.skip;
const application = "platform-reference";
const installation = "reference-installation";
const tenant = "tenant-a";
const name = `oidc_${randomBytes(5).toString("hex")}`;
const readerRole = `${name}_reader`;
const identityReaderRole = `${name}_identity_reader`;
const readerPassword = randomBytes(24).toString("hex");
const identityReaderPassword = randomBytes(24).toString("hex");
let root: Client | undefined;
let admin: Client | undefined;
let reader: Client | undefined;
let identityReader: Client | undefined;
let database = "";
let provider: OidcProviderClient;
let adapter: ProductionOidcAuthenticationAdapter;
let accessToken = "";
let subject = "";
const principalId = "principal_oidc_user";
let adminAccessToken = "";
let readerId = "";
let realmId = "";
let clock = Math.floor(Date.now() / 1000);

const api = async (url: string, init: RequestInit = {}) => {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`Keycloak admin request failed (${response.status})`);
  return response;
};
const json = async (response: Response): Promise<unknown> => response.status === 204 ? null : response.json();

async function passwordToken(base: string, realm: string, username: string, password: string, client: string, secret?: string) {
  const form = new URLSearchParams({ grant_type: "password", client_id: client, username, password });
  if (secret) form.set("client_secret", secret);
  const response = await api(`${base}/realms/${realm}/protocol/openid-connect/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form,
  });
  const body = await json(response) as { access_token?: unknown };
  if (typeof body.access_token !== "string") throw new Error("Keycloak did not issue an access token");
  return body.access_token;
}

async function authorizationCodeToken(): Promise<string> {
  if (!issuer || !clientId || !clientSecret || !userName || !userPassword) throw new Error("OIDC test configuration missing");
  const metadata = await (await api(`${issuer}/.well-known/openid-configuration`)).json() as {
    authorization_endpoint: string; token_endpoint: string; issuer: string;
  };
  if (metadata.issuer !== issuer) throw new Error("Keycloak discovery issuer mismatch");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const nonce = randomBytes(24).toString("base64url");
  const callbackResult: { url?: URL } = {};
  let resolveCallback: (() => void) | undefined;
  const callbackReady = new Promise<void>(resolve => { resolveCallback = resolve; });
  const callback = createServer((request, response) => {
    callbackResult.url = new URL(request.url ?? "/", "http://127.0.0.1");
    response.writeHead(200, { "content-type": "text/plain" }).end("OIDC callback received");
    resolveCallback?.();
  });
  await new Promise<void>((resolve, reject) => callback.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = callback.address();
  if (!address || typeof address === "string") throw new Error("OIDC callback listener unavailable");
  const redirectUri = `http://127.0.0.1:${address.port}/callback`;
  const url = new URL(metadata.authorization_endpoint);
  url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid",
    state, nonce, code_challenge: challenge, code_challenge_method: "S256", prompt: "login" }).toString();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
    await page.locator("#username").fill(userName);
    await page.locator("#password").fill(userPassword);
    await page.locator("#kc-login").click();
    await callbackReady;
    const callbackUrl = callbackResult.url;
    if (!callbackUrl || callbackUrl.pathname !== "/callback" || callbackUrl.searchParams.get("state") !== state) {
      throw new Error("OIDC authorization state mismatch");
    }
    const code = callbackUrl.searchParams.get("code");
    if (!code) throw new Error("OIDC authorization code missing");
    const form = new URLSearchParams({ grant_type: "authorization_code", client_id: clientId,
      redirect_uri: redirectUri, code, code_verifier: verifier });
    const secret = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const response = await api(metadata.token_endpoint, { method: "POST", headers: {
      authorization: `Basic ${secret}`, "content-type": "application/x-www-form-urlencoded",
    }, body: form });
    const body = await json(response) as { access_token?: unknown };
    if (typeof body.access_token !== "string") throw new Error("OIDC code exchange returned no access token");
    return body.access_token;
  } finally {
    await browser.close();
    await new Promise<void>(resolve => callback.close(() => resolve()));
  }
}

suite("W1-T07 live Keycloak OIDC + PostgreSQL membership integration", () => {
  beforeAll(async () => {
    if (!enabled || !pgUrl || !issuer || !keycloakAdminUser || !keycloakAdminPassword || !clientId || !clientSecret) return;
    const url = new URL(pgUrl);
    if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname) || url.pathname !== "/postgres") {
      throw new Error("explicit loopback disposable PostgreSQL URL to postgres is required");
    }
    root = new Client({ connectionString: pgUrl, connectionTimeoutMillis: 4_000 });
    await root.connect();
    const identity = (await root.query<{ version: number; superuser: boolean }>(
      "SELECT current_setting('server_version_num')::int AS version,(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser")).rows[0];
    if (!identity?.superuser || identity.version < 160000 || identity.version >= 170000) throw new Error("requires disposable PostgreSQL 16 superuser");
    database = `${name}_db`;
    await root.query(`CREATE ROLE ${root.escapeIdentifier(readerRole)} LOGIN PASSWORD ${root.escapeLiteral(readerPassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    await root.query(`CREATE DATABASE ${root.escapeIdentifier(database)}`);
    await root.query(`REVOKE CONNECT ON DATABASE ${root.escapeIdentifier(database)} FROM PUBLIC`);
    await root.query(`GRANT CONNECT ON DATABASE ${root.escapeIdentifier(database)} TO ${root.escapeIdentifier(readerRole)}`);
    const adminUrl = new URL(pgUrl); adminUrl.pathname = `/${database}`;
    admin = new Client({ connectionString: adminUrl.toString() }); await admin.connect();
    await admin.query("CREATE TABLE public.platform_applications(id text PRIMARY KEY)");
    await admin.query("CREATE TABLE public.platform_installations(id text PRIMARY KEY,application_id text NOT NULL REFERENCES public.platform_applications(id),UNIQUE(id,application_id))");
    await admin.query("CREATE TABLE public.platform_tenants(id text PRIMARY KEY,application_id text NOT NULL REFERENCES public.platform_applications(id),UNIQUE(id,application_id))");
    await admin.query("INSERT INTO public.platform_applications(id) VALUES($1)", [application]);
    await admin.query("INSERT INTO public.platform_installations(id,application_id) VALUES($1,$2)", [installation, application]);
    await admin.query("INSERT INTO public.platform_tenants(id,application_id) VALUES($1,$2),($3,$2)", [tenant, application, "tenant-b"]);
    await admin.query("CREATE TABLE public.platform_memberships(application_id text NOT NULL,tenant_id text NOT NULL,principal_id text NOT NULL,active boolean NOT NULL,roles text[] NOT NULL,permissions text[] NOT NULL,PRIMARY KEY(application_id,tenant_id,principal_id))");
    await admin.query("INSERT INTO public.platform_memberships(application_id,tenant_id,principal_id,active,roles,permissions) VALUES($1,$2,$3,true,ARRAY['editor'],ARRAY['platform.schema.recovery']),($1,'tenant-b',$3,true,ARRAY['editor'],ARRAY['posts.read'])",
      [application, tenant, principalId]);
    await admin.query("CREATE TABLE public.platform_schema_trusted_actors(login_name text PRIMARY KEY,principal_id text NOT NULL UNIQUE)");
    await admin.query(readFileSync("packages/database/migrations/0072_platform_oidc_principal_links.sql", "utf8"));
    await admin.query(readFileSync("packages/database/migrations/0073_platform_installation_tenant_bindings.sql", "utf8"));
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${admin.escapeIdentifier(readerRole)}`);
    await admin.query(`GRANT SELECT ON public.platform_memberships TO ${admin.escapeIdentifier(readerRole)}`);
    await provisionPlatformOidcIdentityReaderRole(admin, { roleName: identityReaderRole, password: identityReaderPassword });
    await admin.query("INSERT INTO public.platform_installation_tenant_bindings(installation_id,application_id,tenant_id,authorization_reference) VALUES($1,$2,$3,'disposable-test-binding'),($1,$2,'tenant-b','disposable-test-binding')",
      [installation, application, tenant]);
    const readerUrl = new URL(pgUrl); readerUrl.pathname = `/${database}`; readerUrl.username = readerRole; readerUrl.password = readerPassword;
    reader = new Client({ connectionString: readerUrl.toString() }); await reader.connect();
    await assertSafePlatformMembershipReaderRole(reader);
    const identityUrl = new URL(pgUrl); identityUrl.pathname = `/${database}`; identityUrl.username = identityReaderRole; identityUrl.password = identityReaderPassword;
    identityReader = new Client({ connectionString: identityUrl.toString() }); await identityReader.connect();
    await assertSafePlatformOidcIdentityReaderRole(identityReader);

    const issuerUrl = new URL(issuer);
    if (!['127.0.0.1', 'localhost', '::1'].includes(issuerUrl.hostname) || issuerUrl.protocol !== "http:") throw new Error("Keycloak integration issuer must be loopback HTTP");
    provider = new OidcProviderClient({ issuer, clientId, clientSecret, allowInsecureLoopbackForTests: true });
    adapter = new ProductionOidcAuthenticationAdapter({ issuer, audience: "vibress-api", clientId,
      applicationId: application, installationId: installation, jwksSource: provider, revocation: provider,
      membership: new PlatformMembershipResolver(reader), principalResolver: new PlatformOidcPrincipalResolver(identityReader),
      installationTenancy: new PlatformInstallationTenantResolver(identityReader),
      now: () => clock, jwksTtlSeconds: 2, maxTokenLifetimeSeconds: 900,
      allowInsecureLoopbackForTests: true });

    adminAccessToken = await passwordToken(issuerUrl.origin, "master", keycloakAdminUser, keycloakAdminPassword, "admin-cli");
    const response = await api(`${issuerUrl.origin}/admin/realms/${issuerUrl.pathname.split("/").filter(Boolean)[1]}`, {
      headers: { authorization: `Bearer ${adminAccessToken}` },
    });
    const realm = await json(response) as { id?: unknown };
    if (typeof realm.id !== "string") throw new Error("Keycloak realm id unavailable");
    realmId = realm.id;
    const userResponse = await api(`${issuerUrl.origin}/admin/realms/vibress-test/users?username=${encodeURIComponent(userName ?? "")}`, {
      headers: { authorization: `Bearer ${adminAccessToken}` },
    });
    const users = await json(userResponse) as Array<{ id?: unknown }>;
    if (users.length !== 1 || typeof users[0]?.id !== "string") throw new Error("Keycloak test user is not unique");
    readerId = users[0].id;
    accessToken = await authorizationCodeToken();
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: unknown };
    if (typeof claims.sub !== "string") throw new Error("Keycloak access token has no subject");
    subject = claims.sub;
    await admin.query("INSERT INTO public.platform_principal_oidc_identities(issuer,subject,principal_id,authorization_reference) VALUES($1,$2,$3,'disposable-test-fixture')",
      [issuer, subject, principalId]);
  }, 120_000);

  afterAll(async () => {
    if (identityReader) await identityReader.end().catch(() => undefined);
    if (reader) await reader.end().catch(() => undefined);
    if (admin) await admin.end().catch(() => undefined);
    if (root) {
      if (database) {
        await root.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [database]).catch(() => undefined);
        await root.query(`DROP DATABASE IF EXISTS ${root.escapeIdentifier(database)}`).catch(() => undefined);
      }
      await root.query(`DROP ROLE IF EXISTS ${root.escapeIdentifier(readerRole)}`).catch(() => undefined);
      await root.end();
    }
  });

  it("keeps explicit identity links audited, unique, immutable, and unreadable to the identity reader beyond resolution", async () => {
    const audit = await admin?.query("SELECT event,issuer,subject,principal_id,actor_login,authorization_reference FROM public.platform_principal_oidc_identity_audit");
    expect(audit?.rows).toEqual([{ event: "LINKED", issuer, subject, principal_id: principalId, actor_login: "postgres", authorization_reference: "disposable-test-fixture" }]);
    await expect(identityReader?.query("SELECT * FROM public.platform_principal_oidc_identity_audit")).rejects.toMatchObject({ code: "42501" });
    await expect(identityReader?.query("INSERT INTO public.platform_principal_oidc_identities(issuer,subject,principal_id,authorization_reference) VALUES($1,'forged','principal_oidc_user','forged')", [issuer]))
      .rejects.toMatchObject({ code: "42501" });
    await expect(admin?.query("INSERT INTO public.platform_principal_oidc_identities(issuer,subject,principal_id,authorization_reference) VALUES($1,'missing','principal_missing','test')", [issuer]))
      .rejects.toMatchObject({ code: "42501" });
    await expect(admin?.query("INSERT INTO public.platform_principal_oidc_identities(issuer,subject,principal_id,authorization_reference) VALUES($1,$2,$3,'duplicate')", [issuer, subject, principalId]))
      .rejects.toMatchObject({ code: "23505" });
    await expect(admin?.query("UPDATE public.platform_principal_oidc_identities SET principal_id='other_principal' WHERE issuer=$1 AND subject=$2 AND revoked_at IS NULL", [issuer, subject]))
      .rejects.toMatchObject({ code: "42501" });
  });

  it("enforces explicit multi-tenant installation bindings with owner-only, append-audited changes", async () => {
    const tenancy = new PlatformInstallationTenantResolver(identityReader!);
    expect(await tenancy.isTenantBound(asInstallationId(installation), asApplicationId(application), asTenantId(tenant))).toBe(true);
    expect(await tenancy.isTenantBound(asInstallationId(installation), asApplicationId(application), asTenantId("tenant-c"))).toBe(false);
    const audit = await admin?.query("SELECT event,installation_id,application_id,tenant_id,actor_login,authorization_reference FROM public.platform_installation_tenant_binding_audit ORDER BY tenant_id");
    expect(audit?.rows).toHaveLength(2);
    expect(audit?.rows.every(row => row.event === "BOUND" && row.actor_login === "postgres" && row.authorization_reference === "disposable-test-binding")).toBe(true);
    await expect(identityReader?.query("SELECT * FROM public.platform_installation_tenant_binding_audit")).rejects.toMatchObject({ code: "42501" });
    await expect(identityReader?.query("INSERT INTO public.platform_installation_tenant_bindings(installation_id,application_id,tenant_id,authorization_reference) VALUES($1,$2,'tenant-b','forged')", [installation, application]))
      .rejects.toMatchObject({ code: "42501" });
    await expect(admin?.query("INSERT INTO public.platform_installation_tenant_bindings(installation_id,application_id,tenant_id,authorization_reference) VALUES($1,$2,$3,'duplicate')", [installation, application, "tenant-b"]))
      .rejects.toMatchObject({ code: "23505" });
    await expect(admin?.query("UPDATE public.platform_installation_tenant_bindings SET tenant_id='tenant-c' WHERE installation_id=$1 AND tenant_id=$2 AND revoked_at IS NULL", [installation, tenant]))
      .rejects.toMatchObject({ code: "42501" });
  });

  it("authenticates an authorization-code/PKCE user and resolves active membership through the real reader", async () => {
    const principal = await adapter.authenticate({ token: accessToken, tenantId: tenant, applicationId: application, installationId: installation });
    expect(principal.id).toBe(principalId);
    expect(principal.kind).toBe("end_user");
    expect(principal.tenantIds).toEqual([tenant]);
    expect(principal.permissions).toEqual(["platform.schema.recovery"]);
    expect(await new PlatformOidcPrincipalResolver(identityReader!).resolve(issuer!, "unlinked-subject")).toBeNull();
    expect((await provider.load()).keys.length).toBeGreaterThan(0);
  });

  it("denies wrong tenant, suspended/removed membership, changed permission, invalid issuer/audience/signature, and expiry", async () => {
    expect((await adapter.authenticate({ token: accessToken, tenantId: "tenant-b", applicationId: application, installationId: installation })).permissions)
      .toEqual(["posts.read"]);
    await expect(adapter.authenticate({ token: accessToken, tenantId: "tenant-c", applicationId: application, installationId: installation }))
      .rejects.toMatchObject({ code: "installation_tenant_denied" });
    await admin?.query("UPDATE public.platform_memberships SET active=false WHERE principal_id=$1", [principalId]);
    await expect(adapter.authenticate({ token: accessToken, tenantId: tenant, applicationId: application, installationId: installation }))
      .rejects.toMatchObject({ code: "tenant_denied" });
    await admin?.query("UPDATE public.platform_memberships SET active=true,permissions=ARRAY['posts.read'] WHERE principal_id=$1", [principalId]);
    expect((await adapter.authenticate({ token: accessToken, tenantId: tenant, applicationId: application, installationId: installation })).permissions)
      .toEqual(["posts.read"]);
    await admin?.query("DELETE FROM public.platform_memberships WHERE principal_id=$1", [principalId]);
    await expect(adapter.authenticate({ token: accessToken, tenantId: tenant, applicationId: application, installationId: installation }))
      .rejects.toMatchObject({ code: "tenant_denied" });
    await admin?.query("INSERT INTO public.platform_memberships(application_id,tenant_id,principal_id,active,roles,permissions) VALUES($1,$2,$3,true,ARRAY['editor'],ARRAY['platform.schema.recovery'])",
      [application, tenant, principalId]);

    const jwks = await provider.load();
    const wrongIssuer = new OidcPrincipalVerifier({ issuer: `${issuer}/wrong`, audience: "vibress-api", applicationId: application, installationId: installation }, jwks);
    expect(() => wrongIssuer.verify(accessToken)).toThrow(/issuer does not match/);
    const wrongAudience = new OidcPrincipalVerifier({ issuer: issuer!, audience: "foreign-api", applicationId: application, installationId: installation }, jwks);
    expect(() => wrongAudience.verify(accessToken)).toThrow(/audience does not match/);
    const pieces = accessToken.split(".");
    const tampered = `${pieces[0]}.${pieces[1]}.${Buffer.from(randomBytes(64)).toString("base64url")}`;
    const validVerifier = new OidcPrincipalVerifier({ issuer: issuer!, audience: "vibress-api", applicationId: application, installationId: installation }, jwks);
    expect(() => validVerifier.verify(tampered)).toThrow(/signature is not valid/);
    clock += 901;
    await expect(adapter.authenticate({ token: accessToken, tenantId: tenant, applicationId: application, installationId: installation }))
      .rejects.toMatchObject({ code: "token_expired" });
    clock = Math.floor(Date.now() / 1000);
  });

  it("refreshes real JWKS after Keycloak signing-key rotation and denies the logged-out token", async () => {
    let rotationClock = Math.floor(Date.now() / 1000);
    const rotationAdapter = new ProductionOidcAuthenticationAdapter({ issuer: issuer!, audience: "vibress-api", clientId: clientId!,
      applicationId: application, installationId: installation, jwksSource: provider, revocation: provider,
      membership: new PlatformMembershipResolver(reader!), principalResolver: new PlatformOidcPrincipalResolver(identityReader!),
      installationTenancy: new PlatformInstallationTenantResolver(identityReader!),
      now: () => rotationClock, jwksTtlSeconds: 2, maxTokenLifetimeSeconds: 900,
      allowInsecureLoopbackForTests: true });
    await rotationAdapter.authenticate({ token: accessToken, tenantId: tenant, applicationId: application, installationId: installation });
    const base = new URL(issuer!);
    const headers = { authorization: `Bearer ${adminAccessToken}`, "content-type": "application/json" };
    const create = await api(`${base.origin}/admin/realms/vibress-test/components`, { method: "POST", headers, body: JSON.stringify({
      name: `${name}-rsa-rotation`, providerId: "rsa-generated", providerType: "org.keycloak.keys.KeyProvider", parentId: realmId,
      config: { priority: ["200"], algorithm: ["RS256"] },
    }) });
    expect(create.status).toBe(201);
    const metadata = await (await api(`${issuer}/.well-known/openid-configuration`)).json() as { jwks_uri: string };
    let rotatedKid: string | undefined;
    for (let attempt = 0; attempt < 20 && !rotatedKid; attempt += 1) {
      const keys = await (await api(metadata.jwks_uri)).json() as { keys?: Array<{ kid?: string; alg?: string }> };
      rotatedKid = keys.keys?.find(key => key.alg === "RS256" && key.kid !== undefined && key.kid !== JSON.parse(Buffer.from(accessToken.split(".")[0] ?? "", "base64url").toString("utf8")).kid)?.kid;
      if (!rotatedKid) await new Promise(resolve => setTimeout(resolve, 250));
    }
    expect(rotatedKid).toBeTruthy();
    const rotatedToken = await authorizationCodeToken();
    expect(JSON.parse(Buffer.from(rotatedToken.split(".")[0] ?? "", "base64url").toString("utf8")).kid).toBe(rotatedKid);
    expect((await provider.load()).keys.some(key => key.kid === rotatedKid)).toBe(true);
    rotationClock += 31;
    expect((await rotationAdapter.authenticate({ token: rotatedToken, tenantId: tenant, applicationId: application, installationId: installation })).id).toBe(principalId);
    await admin?.query("UPDATE public.platform_installation_tenant_bindings SET revoked_at=clock_timestamp() WHERE installation_id=$1 AND tenant_id=$2 AND revoked_at IS NULL", [installation, tenant]);
    await expect(rotationAdapter.authenticate({ token: rotatedToken, tenantId: tenant, applicationId: application, installationId: installation }))
      .rejects.toMatchObject({ code: "installation_tenant_denied" });
    await admin?.query("INSERT INTO public.platform_installation_tenant_bindings(installation_id,application_id,tenant_id,authorization_reference) VALUES($1,$2,$3,'disposable-reenrollment')", [installation, application, tenant]);
    expect((await rotationAdapter.authenticate({ token: rotatedToken, tenantId: tenant, applicationId: application, installationId: installation })).id).toBe(principalId);

    const logout = await fetch(`${base.origin}/admin/realms/vibress-test/users/${readerId}/logout`, {
      method: "POST", headers: { authorization: `Bearer ${adminAccessToken}` }, redirect: "error", signal: AbortSignal.timeout(8_000),
    });
    expect(logout.status).toBe(204);
    await expect(rotationAdapter.authenticate({ token: rotatedToken, tenantId: tenant, applicationId: application, installationId: installation }))
      .rejects.toMatchObject({ code: "revoked_token" });
    if (!keycloakContainer) throw new Error("disposable Keycloak container identity is required");
    execFileSync("docker", ["stop", keycloakContainer], { stdio: "ignore" });
    await expect(rotationAdapter.authenticate({ token: accessToken, tenantId: tenant, applicationId: application, installationId: installation }))
      .rejects.toMatchObject({ code: "revocation_unavailable" });
    await admin?.query("UPDATE public.platform_principal_oidc_identities SET revoked_at=clock_timestamp() WHERE issuer=$1 AND subject=$2 AND revoked_at IS NULL", [issuer, subject]);
    expect(await new PlatformOidcPrincipalResolver(identityReader!).resolve(issuer!, subject)).toBeNull();
    const left = Buffer.from(accessToken), right = Buffer.from(rotatedToken);
    expect(left.length === right.length && timingSafeEqual(left, right)).toBe(false);
  });
});
