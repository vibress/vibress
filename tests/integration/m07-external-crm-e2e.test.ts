import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Pool } from "pg";
import {
  Queue,
  QueueEvents,
  QUEUE_NAMES,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
  platformActionJobId,
  type PlatformActionQueueJob,
} from "@vibress/queue";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
} from "@vibress/platform-kernel";
import {
  PolicyEngine,
  TenantUnitOfWork,
  createSigningKeyRegistry,
  createWorkerEnvelope,
} from "@vibress/tenancy";
import {
  PlatformInstallationTenantResolver,
  PlatformMembershipResolver,
  PlatformOidcPrincipalResolver,
  PostgresApplicationRegistryStore,
} from "@vibress/database";
import { provisionPlatformRuntimeRole } from "../../packages/database/src/platform-runtime-role";
import { createReferenceServer } from "../../apps/platform-reference/src/server";
import { createReferenceApplication, REFERENCE_APPLICATION_ID } from "../../apps/platform-reference/src/application";
import { ProductionOidcAuthenticationAdapter } from "../../apps/platform-reference/src/production-oidc-authentication-adapter";
import { type OidcJwk } from "../../apps/platform-reference/src/oidc-principal-verifier";
import { PlatformActionWorker } from "../../apps/worker/src/processors/platform-action-worker";
import { cliInitApplication, cliUpgradeApplication } from "../../packages/plugin-sdk/src/cli";
import { validateSdkPackagingGate } from "../../packages/plugin-sdk/src/app-platform-sdk";

const repoRoot = path.resolve(__dirname, "../..");
let tmpDir = "";
let pool: Pool;
let runtimePool: Pool;
let queue: Queue<PlatformActionQueueJob>;
let queueEvents: QueueEvents;
let worker: PlatformActionWorker | null = null;
let jwksServer: Server;
let issuerUrl = "";
let privateKey: KeyObject;
const kid = "m07-crm-jwks-key";
const installIdRaw = `install-m07-${randomUUID()}`;
const tenantARaw = `tenant-m07-a-${randomUUID().slice(0, 8)}`;
const tenantBRaw = `tenant-m07-b-${randomUUID().slice(0, 8)}`;
const runtimeRoleName = `m07_crm_rt_${Date.now().toString(36)}`;
const runtimePassword = `m07_crm_pw_${Date.now().toString(36)}`;
const signingSecret = "m07-crm-worker-envelope-secret";

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function issueJwt(sub: string, appId: string, installationId: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "at+jwt", kid }));
  const payload = base64url(
    JSON.stringify({
      iss: issuerUrl,
      aud: "vibress-ref",
      azp: "vibress-ref-client",
      client_id: "vibress-ref-client",
      sub,
      jti: randomUUID(),
      scope: "platform:access",
      iat: nowSec - 10,
      exp: nowSec + 300,
      vib_application_id: appId,
      vib_installation_id: installationId,
    }),
  );
  const sig = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKey);
  return `${header}.${payload}.${base64url(sig)}`;
}

describe("M07 packed SDK, upgrade contract, and real authenticated PG16/RLS/Worker CRM E2E", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });

    const kp = generateKeyPairSync("rsa", { modulusLength: 2048 });
    privateKey = kp.privateKey;
    const jwk = kp.publicKey.export({ format: "jwk" }) as JsonWebKey;
    const publicJwk: OidcJwk = { kty: jwk.kty, kid, alg: "RS256", use: "sig", n: jwk.n, e: jwk.e };
    jwksServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicJwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const addr = jwksServer.address() as { port: number };
    issuerUrl = `http://127.0.0.1:${addr.port}`;

    const provClient = await pool.connect();
    try {
      await provisionPlatformRuntimeRole(
        provClient,
        { roleName: runtimeRoleName, password: runtimePassword },
        {
          version: 2,
          profile: "m07-crm-e2e-runtime",
          schemas: ["public"],
          relations: [
            { schema: "public", relation: "platform_crm_customers", kind: "table", privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
            { schema: "public", relation: "platform_worker_effect_receipts", kind: "table", privileges: ["SELECT", "INSERT"] },
          ],
          sequences: [],
          functions: [],
        },
      );
    } finally {
      provClient.release();
    }
    const rtUrl = new URL(dbUrl);
    rtUrl.username = runtimeRoleName;
    rtUrl.password = runtimePassword;
    runtimePool = new Pool({ connectionString: rtUrl.toString() });

    const connection = getBullMqRedisConnection();
    const isolation = getQueueIsolationOptions();
    queue = new Queue<PlatformActionQueueJob>(QUEUE_NAMES.PLATFORM_ACTIONS, { connection, ...isolation });
    queueEvents = new QueueEvents(QUEUE_NAMES.PLATFORM_ACTIONS, { connection, ...isolation });
    await queueEvents.waitUntilReady();

    tmpDir = mkdtempSync(path.join(os.tmpdir(), "vibress-m07-ext-"));
  }, 30000);

  afterAll(async () => {
    if (worker) await worker.stop().catch(() => undefined);
    if (queueEvents) await queueEvents.close().catch(() => undefined);
    if (queue) await queue.close().catch(() => undefined);
    if (jwksServer) await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    if (runtimePool) await runtimePool.end().catch(() => undefined);
    if (pool) {
      await pool.query(`DELETE FROM platform_worker_effect_receipts WHERE installation_id = $1`, [installIdRaw]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_crm_customers WHERE tenant_id IN ($1, $2)`, [tenantARaw, tenantBRaw]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_installation_tenant_bindings WHERE installation_id = $1`, [installIdRaw]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_memberships WHERE tenant_id IN ($1, $2)`, [tenantARaw, tenantBRaw]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_tenants WHERE id IN ($1, $2)`, [tenantARaw, tenantBRaw]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_installations WHERE id = $1`, [installIdRaw]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_workflow_runs WHERE installation_id = $1`, [installIdRaw]).catch(() => undefined);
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
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("M07-E05/E08/E10: packs SDK, compiles standalone consumer, preserves upgrades, and executes real authenticated OIDC -> PG16 FORCE RLS -> BullMQ Worker CRM flow", async () => {
    // 1. Pack @vibress/plugin-sdk to tarball (local artifact, no npm publish)
    const sdkDir = path.join(repoRoot, "packages/plugin-sdk");
    execFileSync("pnpm", ["run", "build"], { cwd: sdkDir, encoding: "utf8" });
    const packOut = execFileSync("pnpm", ["pack", "--pack-destination", tmpDir], {
      cwd: sdkDir,
      encoding: "utf8",
    });
    const tgzName = packOut.trim().split(/\r?\n/).find((l) => l.endsWith(".tgz"));
    expect(tgzName).toBeDefined();
    const tgzPath = path.isAbsolute(tgzName!) ? tgzName! : path.join(tmpDir, path.basename(tgzName!));
    expect(existsSync(tgzPath)).toBe(true);

    // 2. Scaffold external CRM app outside monorepo & compile with strict tsc
    const extAppDir = path.join(tmpDir, "external-crm-app");
    mkdirSync(extAppDir, { recursive: true });
    const written = cliInitApplication(extAppDir, "crm", "acme-crm", "Acme CRM");
    expect(written.length).toBe(5);

    const nodeModulesSdk = path.join(extAppDir, "node_modules", "@vibress", "plugin-sdk");
    mkdirSync(nodeModulesSdk, { recursive: true });
    execFileSync("tar", ["-xzf", tgzPath, "-C", nodeModulesSdk, "--strip-components=1"]);

    const kernelDir = path.join(repoRoot, "packages/platform-kernel");
    const kernelPackOut = execFileSync("pnpm", ["pack", "--pack-destination", tmpDir], {
      cwd: kernelDir,
      encoding: "utf8",
    });
    const kernelTgzName = kernelPackOut.trim().split(/\r?\n/).find((l) => l.endsWith(".tgz"));
    expect(kernelTgzName).toBeDefined();
    const kernelTgzPath = path.isAbsolute(kernelTgzName!)
      ? kernelTgzName!
      : path.join(tmpDir, path.basename(kernelTgzName!));
    const nodeModulesKernel = path.join(extAppDir, "node_modules", "@vibress", "platform-kernel");
    mkdirSync(nodeModulesKernel, { recursive: true });
    execFileSync("tar", ["-xzf", kernelTgzPath, "-C", nodeModulesKernel, "--strip-components=1"]);

    const customRouteContent = [
      `import { cliGenerateKeypair, cliSign, cliVerify, defineNativeAdminActionV1, SDK_VERSION } from "@vibress/plugin-sdk";`,
      `const keys = cliGenerateKeypair();`,
      `const payload = new Uint8Array([1]);`,
      `cliVerify(payload, cliSign(payload, keys.privateKeyPem), keys.publicKeyPem);`,
      `export const dealApprovalAction = defineNativeAdminActionV1({`,
      `  id: "deal.approve",`,
      `  resourceId: "deals",`,
      `  operation: "update",`,
      `});`,
      `export const sdkVersionUsed = SDK_VERSION;`,
    ].join("\n");
    writeFileSync(path.join(extAppDir, "src", "routes.ts"), customRouteContent, "utf8");
    writeFileSync(
      path.join(extAppDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["src/**/*.ts"],
        exclude: ["src/**/*.test.ts"],
      }),
      "utf8",
    );
    execFileSync(path.join(repoRoot, "node_modules/.bin/tsc"), ["--project", path.join(extAppDir, "tsconfig.json")], {
      cwd: extAppDir,
      encoding: "utf8",
    });

    // 3. M07-E05 Upgrade UX: dry-run, apply, downgrade refusal, handwritten preservation
    const dryRun = cliUpgradeApplication(extAppDir, { toAbi: "1.2.0", apply: false, requiresMigration: true });
    expect(dryRun.compatible).toBe(true);
    expect(dryRun.generatedFilesUpdated).toEqual(["vibress.app.json"]);
    expect(dryRun.handwrittenFilesPreserved).toEqual(["src/index.ts", "src/routes.ts"]);
    expect(dryRun.restoreGuidance.length).toBeGreaterThanOrEqual(3);

    const applied = cliUpgradeApplication(extAppDir, { toAbi: "1.2.0", apply: true });
    expect(applied.compatible).toBe(true);
    expect(readFileSync(path.join(extAppDir, "src", "routes.ts"), "utf8")).toBe(customRouteContent);

    const downgrade = cliUpgradeApplication(extAppDir, { toAbi: "0.9.0", apply: false });
    expect(downgrade.compatible).toBe(false);
    expect(downgrade.breakingReasons[0]).toContain("downgrade");

    expect(validateSdkPackagingGate({ name: "@vibress/plugin-sdk", private: true, publishAuthorized: false }).publishable).toBe(false);

    // 4. M07-E10 REAL authenticated standalone CRM runtime (OIDC JWKS + PG16 FORCE RLS + BullMQ PlatformActionWorker)
    const appDef = createReferenceApplication();
    const appId = asApplicationId(REFERENCE_APPLICATION_ID);
    const installId = asInstallationId(installIdRaw);
    const tenantA = asTenantId(tenantARaw);
    const tenantB = asTenantId(tenantBRaw);
    const principalAId = asPrincipalId(`m07_user_a_${randomUUID().slice(0, 8)}`);
    const principalASub = `oidc-sub-a-${randomUUID().slice(0, 8)}`;

    const registryStore = new PostgresApplicationRegistryStore(pool);
    await registryStore.sync(appDef, { actor: "m07-crm-e2e", allowUpdate: true });
    await pool.query(
      `INSERT INTO public.platform_installations (id, application_id, environment, artifact_digest)
       VALUES ($1, $2, 'test', $3) ON CONFLICT (id) DO NOTHING`,
      [installIdRaw, REFERENCE_APPLICATION_ID, "d".repeat(64)],
    );
    await pool.query(
      `INSERT INTO public.platform_tenants (id, application_id, name)
       VALUES ($1, $3, 'Acme Tenant A'), ($2, $3, 'Beta Tenant B') ON CONFLICT (id) DO NOTHING`,
      [tenantARaw, tenantBRaw, REFERENCE_APPLICATION_ID],
    );
    await pool.query(
      `INSERT INTO public.platform_installation_tenant_bindings (installation_id, application_id, tenant_id, authorization_reference)
       VALUES ($1, $2, $3, 'M07-BIND-A'), ($1, $2, $4, 'M07-BIND-B')`,
      [installIdRaw, REFERENCE_APPLICATION_ID, tenantARaw, tenantBRaw],
    );
    await pool.query(
      `INSERT INTO public.platform_memberships (application_id, tenant_id, principal_id, active, roles, permissions)
       VALUES ($1, $2, $3, true, $4, $5)`,
      [REFERENCE_APPLICATION_ID, tenantARaw, principalAId, ["editor"], ["crm.customers.read", "crm.customers.write", "crm.deals.approve"]],
    );
    await pool.query(
      `INSERT INTO public.platform_principal_oidc_identities (issuer, subject, principal_id, authorization_reference)
       VALUES ($1, $2, $3, 'M07-OIDC-A')`,
      [issuerUrl, principalASub, principalAId],
    );
    await pool.query(
      `INSERT INTO public.platform_crm_customers (id, application_id, tenant_id, name)
       VALUES ($1, $3, $4, 'Tenant A Customer'), ($2, $3, $5, 'Tenant B Secret Customer')`,
      [`cust-a-${randomUUID().slice(0, 8)}`, `cust-b-${randomUUID().slice(0, 8)}`, REFERENCE_APPLICATION_ID, tenantARaw, tenantBRaw],
    );

    const jwksRes = await fetch(`${issuerUrl}/.well-known/jwks.json`);
    const jwks = (await jwksRes.json()) as { keys: OidcJwk[] };
    const unitOfWork = new TenantUnitOfWork(runtimePool, {
      expectedDatabaseRole: runtimeRoleName,
      installationId: installId,
    });
    const membershipResolver = new PlatformMembershipResolver(pool);

    const prevDisposable = process.env.VIBRESS_DISPOSABLE_ONLY;
    process.env.VIBRESS_DISPOSABLE_ONLY = "true";
    try {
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

      const server = await createReferenceServer({
        application: appDef,
        installationId: installId,
        policy: new PolicyEngine([{ id: "allow-crm", action: "crm.customers.*", effect: "allow" }]),
        policyVersion: "m07-v1",
        kernelVersion: "1.2.0",
        unitOfWork,
        oidc,
        membershipResolver,
      });

      const tokenA = issueJwt(principalASub, REFERENCE_APPLICATION_ID, installIdRaw);
      try {
        // Tenant A authenticated read returns ONLY Tenant A rows (FORCE RLS)
        const listA = await server.app.inject({
          method: "GET",
          url: "/crm/customers",
          headers: { authorization: `Bearer ${tokenA}`, "x-tenant-id": tenantARaw },
        });
        expect(listA.statusCode).toBe(200);
        const bodyA = listA.json() as { customers?: Array<{ name: string }> };
        expect(bodyA.customers?.map((c) => c.name)).toEqual(["Tenant A Customer"]);

        // Cross-tenant attempt by Tenant A against Tenant B is denied fail-closed
        const crossTenant = await server.app.inject({
          method: "GET",
          url: "/crm/customers",
          headers: { authorization: `Bearer ${tokenA}`, "x-tenant-id": tenantBRaw },
        });
        expect([401, 403]).toContain(crossTenant.statusCode);

        // Real signed WorkerEnvelope -> BullMQ -> PlatformActionWorker -> atomic PG16 receipt
        const keyRegistry = createSigningKeyRegistry([
          { keyId: "m07-k1", installationId: installIdRaw, secret: signingSecret, status: "active" },
        ]);
        worker = new PlatformActionWorker({
          concurrency: 1,
          verification: {
            keyRegistry,
            expectedApplicationId: REFERENCE_APPLICATION_ID,
            expectedInstallationId: installIdRaw,
            now: Date.now(),
            maxAgeSeconds: 300,
          },
          principals: {
            async resolve({ applicationId: resolvedApp, principalId: resolvedPrincipal }) {
              if (resolvedApp !== REFERENCE_APPLICATION_ID || resolvedPrincipal !== principalAId) return null;
              return {
                id: principalAId,
                kind: "staff",
                applicationId: appId,
                tenantIds: [tenantA],
                roles: ["editor"],
                permissions: ["crm.deals.approve"],
              };
            },
          },
          memberships: membershipResolver,
          policyVersion: "m07-v1",
          assertCurrentAuthority: async (_tx, env) => {
            const current = await membershipResolver.resolve(
              asPrincipalId(env.principalId),
              asApplicationId(env.applicationId),
              asTenantId(env.tenantId),
            );
            if (!current?.active) {
              throw new Error("STALE_AUTHORITY");
            }
          },
          unitOfWork,
          handlers: {
            "crm.deal.approved": async () => {
              // Side effect runs inside TenantUnitOfWork with atomic receipt
            },
          },
        });
        await worker.start();

        const nonce = `m07-deal-${randomUUID()}`;
        const envelope = createWorkerEnvelope(
          {
            applicationId: REFERENCE_APPLICATION_ID,
            installationId: installIdRaw,
            tenantId: tenantARaw,
            principalId: principalAId,
            jobType: "crm.deal.approved",
            schemaRevision: "1",
            nonce,
            issuedAt: Date.now(),
            keyId: "m07-k1",
            payload: { dealId: "deal-1", stage: "approved" },
          },
          signingSecret,
        );
        const jobId = platformActionJobId({
          installationId: installIdRaw,
          applicationId: REFERENCE_APPLICATION_ID,
          tenantId: tenantARaw,
          nonce,
        });
        const job = await queue.add("crm.deal.approved", { envelope }, { jobId });
        await job.waitUntilFinished(queueEvents, 15_000);

        const receiptCount = await pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM platform_worker_effect_receipts WHERE installation_id = $1 AND tenant_id = $2 AND nonce = $3`,
          [installIdRaw, tenantARaw, nonce],
        );
        expect(receiptCount.rows[0]?.count).toBe(1);

        // Real PG16 membership revocation immediately denies subsequent API requests
        await pool.query(
          `UPDATE public.platform_memberships SET active = false WHERE application_id = $1 AND tenant_id = $2 AND principal_id = $3`,
          [REFERENCE_APPLICATION_ID, tenantARaw, principalAId],
        );
        const afterRevoke = await server.app.inject({
          method: "GET",
          url: "/crm/customers",
          headers: { authorization: `Bearer ${tokenA}`, "x-tenant-id": tenantARaw },
        });
        expect([401, 403]).toContain(afterRevoke.statusCode);
      } finally {
        await server.app.close();
      }
    } finally {
      if (prevDisposable === undefined) delete process.env.VIBRESS_DISPOSABLE_ONLY;
      else process.env.VIBRESS_DISPOSABLE_ONLY = prevDisposable;
    }
  }, 60000);

  it("M07-E06: developer quickstart and upgrade documentation exists and covers required sections", () => {
    const doc = readFileSync(path.join(repoRoot, "docs/DEVELOPER-QUICKSTART-AND-UPGRADE.md"), "utf8");
    expect(doc).toContain("Quickstart");
    expect(doc).toContain("Upgrade UX");
    expect(doc).toContain("Production Checklist");
  });
});
