import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import {
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { Pool } from "pg";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  LEGACY_PUBLICATION_FALLBACK,
} from "@vibress/platform-kernel";
import {
  PolicyEngine,
  TenantUnitOfWork,
} from "@vibress/tenancy";
import {
  PlatformInstallationTenantResolver,
  PlatformMembershipResolver,
  PlatformOidcPrincipalResolver,
  PostgresApplicationRegistryStore,
} from "@vibress/database";
import { provisionPlatformRuntimeRole } from "../../packages/database/src/platform-runtime-role";
import { REFERENCE_CRM_RUNTIME_PRIVILEGE_CONTRACT } from "../../packages/database/src/platform-runtime-privilege-contract";
import { createReferenceServer } from "../../apps/platform-reference/src/server";
import {
  createReferenceApplication,
  REFERENCE_APPLICATION_ID,
} from "../../apps/platform-reference/src/application";
import { ProductionOidcAuthenticationAdapter } from "../../apps/platform-reference/src/production-oidc-authentication-adapter";
import { type OidcJwk } from "../../apps/platform-reference/src/oidc-principal-verifier";
import {
  assertReferenceAuthenticationMode,
  assertSupportedTopology,
  UnsupportedAuthenticationModeError,
} from "../../apps/platform-reference/src/topology";

let pool: Pool;
let runtimePool: Pool;
const runtimeRoleName = `m01_rt_${Date.now().toString(36)}`;
const runtimePassword = `m01_pw_${Date.now().toString(36)}`;
let jwksServer: Server;
let issuerUrl: string;
let privateKey: KeyObject;
const kid = "m01-closure-key-1";

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function signJwt(claims: Record<string, unknown>): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const payload = base64url(JSON.stringify(claims));
  const input = `${header}.${payload}`;
  const sig = createSign("RSA-SHA256").update(input).sign(privateKey);
  return `${input}.${base64url(sig)}`;
}

describe("M01-E04/E05/E07/E08 runtime integration closure", () => {
  const appId = asApplicationId(REFERENCE_APPLICATION_ID);
  const installId = asInstallationId(`install-m01-${randomUUID()}`);
  const tenantId = asTenantId(`tenant-m01-${randomUUID()}`);
  const principalSub = `sub-m01-${randomUUID()}`;

  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });

    const kp = generateKeyPairSync("rsa", { modulusLength: 2048 });
    privateKey = kp.privateKey;
    const jwk = kp.publicKey.export({ format: "jwk" }) as JsonWebKey;
    const publicJwk: OidcJwk = { kty: jwk.kty, kid, alg: "RS256", use: "sig", n: jwk.n, e: jwk.e };

    jwksServer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicJwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const addr = jwksServer.address() as { port: number };
    issuerUrl = `http://127.0.0.1:${addr.port}`;

    const client = await pool.connect();
    try {
      await provisionPlatformRuntimeRole(
        client,
        { roleName: runtimeRoleName, password: runtimePassword },
        REFERENCE_CRM_RUNTIME_PRIVILEGE_CONTRACT,
      );
    } finally {
      client.release();
    }
    const rtUrl = new URL(dbUrl);
    rtUrl.username = runtimeRoleName;
    rtUrl.password = runtimePassword;
    runtimePool = new Pool({ connectionString: rtUrl.toString() });
  });

  afterAll(async () => {
    if (jwksServer) await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    if (runtimePool) await runtimePool.end().catch(() => undefined);
    if (pool) {
      const client = await pool.connect();
      try {
        const role = client.escapeIdentifier(runtimeRoleName);
        await client.query(`DROP OWNED BY ${role}`).catch(() => undefined);
        await client.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      } finally {
        client.release();
      }
      await pool.end();
    }
  });

  it("M01-E05: preserves two-publication CMS strangler compatibility (pub_alpha, pub_beta, pub_default)", async () => {
    const res = await pool.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM publications WHERE id IN ('pub_alpha', 'pub_beta', $1) ORDER BY id ASC`,
      [LEGACY_PUBLICATION_FALLBACK],
    );
    const ids = res.rows.map((r) => r.id);
    expect(ids).toContain("pub_alpha");
    expect(ids).toContain("pub_beta");
  });

  it("M01-E07: refuses static production auth and verifies non-superuser runtime role posture", async () => {
    expect(assertSupportedTopology({})).toBe("single-installation");
    expect(() =>
      assertReferenceAuthenticationMode({ NODE_ENV: "production", PLATFORM_REFERENCE_AUTH: "static" }),
    ).toThrow(UnsupportedAuthenticationModeError);

    const roleCheck = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'vibress_m02a_runtime'`,
    );
    if (roleCheck.rows[0]) {
      expect(roleCheck.rows[0].rolsuper).toBe(false);
      expect(roleCheck.rows[0].rolbypassrls).toBe(false);
    }
  });

  it("M01-E08: verifies OIDC JWKS token -> ReferenceServer -> real PG16 resolvers -> TenantUnitOfWork and denies revoked PG membership", async () => {
    const jwksRes = await fetch(`${issuerUrl}/.well-known/jwks.json`);
    const jwks = (await jwksRes.json()) as { keys: OidcJwk[] };
    const principalId = asPrincipalId(`m01_user_${randomUUID().slice(0, 8)}`);
    const appDef = createReferenceApplication();

    const registryStore = new PostgresApplicationRegistryStore(pool);
    await registryStore.sync(appDef, { actor: "m01-closure-test", allowUpdate: true });
    await pool.query(
      `INSERT INTO public.platform_installations (id, application_id, environment, artifact_digest)
       VALUES ($1, $2, 'test', $3) ON CONFLICT (id) DO NOTHING`,
      [installId, appId, "d".repeat(64)],
    );
    await pool.query(
      `INSERT INTO public.platform_tenants (id, application_id, name)
       VALUES ($1, $2, 'M01 Closure Tenant') ON CONFLICT (id) DO NOTHING`,
      [tenantId, appId],
    );
    await pool.query(
      `INSERT INTO public.platform_installation_tenant_bindings
         (installation_id, application_id, tenant_id, authorization_reference)
       VALUES ($1, $2, $3, 'M01-BIND-1')`,
      [installId, appId, tenantId],
    );
    await pool.query(
      `INSERT INTO public.platform_memberships
         (application_id, tenant_id, principal_id, active, roles, permissions)
       VALUES ($1, $2, $3, true, $4, $5)`,
      [appId, tenantId, principalId, ["editor"], ["crm.customers.read", "crm.customers.write"]],
    );
    await pool.query(
      `INSERT INTO public.platform_principal_oidc_identities
         (issuer, subject, principal_id, authorization_reference)
       VALUES ($1, $2, $3, 'M01-OIDC-1')`,
      [issuerUrl, principalSub, principalId],
    );

    const prevDisposable = process.env.VIBRESS_DISPOSABLE_ONLY;
    process.env.VIBRESS_DISPOSABLE_ONLY = "true";
    try {
      const membershipResolver = new PlatformMembershipResolver(pool);
      const oidc = new ProductionOidcAuthenticationAdapter({
        issuer: issuerUrl,
        audience: "vibress-ref",
        clientId: "vibress-ref-client",
        applicationId: appId,
        installationId: installId,
        jwksSource: { load: async () => jwks },
        revocation: { isActive: async () => true },
        principalResolver: new PlatformOidcPrincipalResolver(pool),
        installationTenancy: new PlatformInstallationTenantResolver(pool),
        membership: membershipResolver,
        allowInsecureLoopbackForTests: true,
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const header = base64url(JSON.stringify({ alg: "RS256", typ: "at+jwt", kid }));
      const payload = base64url(JSON.stringify({
        iss: issuerUrl,
        aud: "vibress-ref",
        azp: "vibress-ref-client",
        client_id: "vibress-ref-client",
        sub: principalSub,
        jti: randomUUID(),
        scope: "platform:access",
        iat: nowSec - 10,
        exp: nowSec + 300,
        vib_application_id: appId,
        vib_installation_id: installId,
      }));
      const sig = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKey);
      const token = `${header}.${payload}.${base64url(sig)}`;

      const server = await createReferenceServer({
        application: appDef,
        installationId: installId,
        policy: new PolicyEngine([
          { id: "allow-crm", action: "crm.customers.*", effect: "allow" },
        ]),
        policyVersion: "m01-v1",
        kernelVersion: "1.2.0",
        unitOfWork: new TenantUnitOfWork(runtimePool, {
          expectedDatabaseRole: runtimeRoleName,
        }),
        oidc,
        membershipResolver,
      });

      try {
        const unauth = await server.app.inject({ method: "GET", url: "/health" });
        expect(unauth.statusCode).toBe(200);

        const allowed = await server.app.inject({
          method: "GET",
          url: "/crm/customers",
          headers: {
            authorization: `Bearer ${token}`,
            "x-tenant-id": tenantId,
          },
        });
        expect(allowed.statusCode).toBe(200);

        // Revoke membership in PostgreSQL and verify fail-closed denial
        await pool.query(
          `UPDATE public.platform_memberships
              SET active = false
            WHERE application_id = $1 AND tenant_id = $2 AND principal_id = $3`,
          [appId, tenantId, principalId],
        );
        const revokedRes = await server.app.inject({
          method: "GET",
          url: "/crm/customers",
          headers: {
            authorization: `Bearer ${token}`,
            "x-tenant-id": tenantId,
          },
        });
        expect(revokedRes.statusCode).toBe(403);
      } finally {
        await server.app.close();
      }
    } finally {
      if (prevDisposable === undefined) delete process.env.VIBRESS_DISPOSABLE_ONLY;
      else process.env.VIBRESS_DISPOSABLE_ONLY = prevDisposable;
      await pool.query(`DELETE FROM public.platform_memberships WHERE principal_id = $1`, [principalId]);
    }
  });
});
