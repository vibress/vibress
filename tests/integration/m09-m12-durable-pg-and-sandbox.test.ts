import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { Pool } from "pg";
import { cleanupOrphanedSandboxContainers, recordCloudUsageEventPg, runInIsolatedOsProcess, runInLinuxContainerSandbox } from "@vibress/platform-kernel";
import type { VisualAppIr } from "@vibress/api-contracts";
import { registerPlatformVisualBuilderRoutes } from "../../apps/api/src/routes/platform-visual-builder";

let pool: Pool;
const installId = `install-durable-${randomUUID()}`;

const sampleIr: VisualAppIr = {
  irVersion: 1,
  studioDocumentVersion: 1,
  appId: "crm-durable-app",
  forms: [{ id: "f1", fields: [{ id: "name", label: "الاسم", kind: "text", required: true }] }],
  pages: [
    { id: "p1", route: "/ar/crm", locale: "ar", dir: "rtl", developerOwned: false, bindings: ["contacts.list"], layout: "two-column" },
    { id: "p-code", route: "/custom-deal", locale: "en", dir: "ltr", developerOwned: true, bindings: ["deals.approve"] },
  ],
};

describe("AI-Native Closure: PG16 Visual Builder Persistence, OS Process Sandbox & Durable Cloud Metering", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
  });

  afterAll(async () => {
    if (pool) {
      const client = await pool.connect();
      try {
        await client.query("SELECT set_config('vibress.installation_id', $1, false)", [installId]);
        await client.query("SELECT set_config('vibress.application_id', 'crm-app', false)");
        await client.query("SELECT set_config('vibress.tenant_id', 'tenant-a', false)");
        await client.query(`DELETE FROM platform_visual_app_irs WHERE installation_id = $1`, [installId]);
        await client.query(`DELETE FROM platform_cloud_usage_events WHERE installation_id = $1`, [installId]);
      } finally {
        client.release();
      }
      await pool.end();
    }
  });

  it("M09: persists VisualAppIr to PG16 with RLS, optimistic concurrency 409, and developerOwned preservation", async () => {
    const app = Fastify();
    registerPlatformVisualBuilderRoutes(app, {
      pool,
      resolveContext: async (headers) => {
        if (!headers["x-principal"]) return null;
        return {
          installationId: installId,
          applicationId: "crm-app",
          tenantId: String(headers["x-tenant"] ?? "tenant-a"),
          principalId: String(headers["x-principal"]),
          permissions: String(headers["x-perms"] ?? "visual_builder.read,visual_builder.write").split(","),
        };
      },
    });

    const unauth = await app.inject({ method: "GET", url: "/api/platform/v1/visual-builder/apps/crm-durable-app" });
    expect(unauth.statusCode).toBe(401);

    const create = await app.inject({
      method: "PUT",
      url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1", "x-tenant": "tenant-a" },
      payload: { ir: sampleIr },
    });
    expect(create.statusCode).toBe(201);
    expect(create.json().epoch).toBe(1);

    // Cross-tenant read returns 404 due to tenant RLS isolation
    const crossTenant = await app.inject({
      method: "GET",
      url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u2", "x-tenant": "tenant-b" },
    });
    expect(crossTenant.statusCode).toBe(404);

    // Malformed IR must be a client error, not a thrown TypeError or a persisted record.
    const malformed = await app.inject({ method: "PUT", url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1" }, payload: { ir: { ...sampleIr, forms: null } } });
    expect(malformed.statusCode).toBe(400);
    const badEpoch = await app.inject({ method: "PUT", url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1" }, payload: { ir: sampleIr, expectedEpoch: "1" } });
    expect(badEpoch.statusCode).toBe(400);
    const omittedEpoch = await app.inject({ method: "PUT", url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1" }, payload: { ir: sampleIr } });
    expect(omittedEpoch.statusCode).toBe(409);
    expect(omittedEpoch.json().epoch).toBe(1);
    const forbidden = await app.inject({ method: "PUT", url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1", "x-perms": "visual_builder.read" }, payload: { ir: sampleIr, expectedEpoch: 1 } });
    expect(forbidden.statusCode).toBe(403);
    const raceIr = { ...sampleIr, appId: "crm-durable-race" };
    const creations = await Promise.all([0, 1].map(() => app.inject({ method: "PUT",
      url: "/api/platform/v1/visual-builder/apps/crm-durable-race", headers: { "x-principal": "u1" }, payload: { ir: raceIr, expectedEpoch: 0 } })));
    expect(creations.map((r) => r.statusCode).sort()).toEqual([201, 409]);

    // Stale epoch returns 409 CONFLICT_RECOVERABLE
    const stale = await app.inject({
      method: "PUT",
      url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1", "x-tenant": "tenant-a" },
      payload: { expectedEpoch: 0, ir: sampleIr },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().status).toBe("CONFLICT_RECOVERABLE");

    // Valid update preserves developerOwned route
    const hijackedIr: VisualAppIr = {
      ...sampleIr,
      pages: sampleIr.pages.map((p) => (p.id === "p-code" ? { ...p, route: "/hijack", developerOwned: false } : p)),
    };
    const updated = await app.inject({
      method: "PUT",
      url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1", "x-tenant": "tenant-a" },
      payload: { expectedEpoch: 1, ir: hijackedIr },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().epoch).toBe(2);
    expect(updated.json().ir.pages.find((p: { id: string }) => p.id === "p-code").route).toBe("/custom-deal");
    // Invalid RTL direction returns 400 VISUAL_VALIDATION_ERROR
    const badRtl = await app.inject({
      method: "PUT",
      url: "/api/platform/v1/visual-builder/apps/crm-durable-app",
      headers: { "x-principal": "u1", "x-tenant": "tenant-a" },
      payload: {
        expectedEpoch: 2,
        ir: {
          ...sampleIr,
          pages: [{ id: "p-bad", route: "/ar/bad", locale: "ar", dir: "ltr", developerOwned: false, bindings: [] }],
        },
      },
    });
    expect(badRtl.statusCode).toBe(400);
    expect(badRtl.json().error).toBe("VISUAL_VALIDATION_ERROR");

    // Non-owner role is still bound by FORCE ROW LEVEL SECURITY on 0065 tables
    const nonOwnerRole = `vb_nonowner_${randomUUID().slice(0, 8)}`;
    const client = await pool.connect();
    try {
      await client.query(`CREATE ROLE ${nonOwnerRole} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`);
      await client.query(`GRANT SELECT, INSERT ON platform_visual_app_irs, platform_cloud_usage_events TO ${nonOwnerRole}`);
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${nonOwnerRole}`);
      await client.query("SELECT set_config('vibress.installation_id', $1, true)", [installId]);
      await client.query("SELECT set_config('vibress.application_id', 'crm-app', true)");
      await client.query("SELECT set_config('vibress.tenant_id', 'tenant-b', true)");
      const deniedRead = await client.query(`SELECT COUNT(*)::int AS cnt FROM platform_visual_app_irs WHERE installation_id = $1`, [installId]);
      expect(deniedRead.rows[0]?.cnt).toBe(0);
      await client.query("SELECT set_config('vibress.tenant_id', 'tenant-a', true)");
      const allowed = await client.query("SELECT COUNT(*)::int AS cnt FROM platform_visual_app_irs WHERE installation_id = $1", [installId]);
      expect(allowed.rows[0]?.cnt).toBe(2);
      await client.query("SELECT set_config('vibress.installation_id', 'another-installation', true)");
      const crossInstall = await client.query("SELECT COUNT(*)::int AS cnt FROM platform_visual_app_irs WHERE installation_id = $1", [installId]);
      expect(crossInstall.rows[0]?.cnt).toBe(0);
      await client.query("SAVEPOINT cross_install_write");
      await expect(client.query(
        `INSERT INTO platform_visual_app_irs (installation_id, application_id, tenant_id, app_id, ir_json, updated_by)
         VALUES ($1, 'crm-app', 'tenant-a', 'blocked-write', $2::jsonb, 'u1')`,
        [installId, JSON.stringify(sampleIr)],
      )).rejects.toMatchObject({ code: "42501" });
      await client.query("ROLLBACK TO SAVEPOINT cross_install_write");
      await client.query("SAVEPOINT cross_install_cloud_write");
      await expect(client.query(
        `INSERT INTO platform_cloud_usage_events (installation_id, application_id, tenant_id, event_id, units, provider_mode)
         VALUES ($1, 'crm-app', 'tenant-a', 'blocked-write', 1, 'disposable-test')`, [installId],
      )).rejects.toMatchObject({ code: "42501" });
      await client.query("ROLLBACK TO SAVEPOINT cross_install_cloud_write");
      await client.query("SELECT set_config('vibress.installation_id', '', true)");
      const missingInstall = await client.query("SELECT COUNT(*)::int AS cnt FROM platform_visual_app_irs WHERE installation_id = $1", [installId]);
      expect(missingInstall.rows[0]?.cnt).toBe(0);
      await client.query("COMMIT");
    } finally {
      await client.query("RESET ROLE").catch(() => {});
      await client.query(`REVOKE ALL ON platform_visual_app_irs, platform_cloud_usage_events FROM ${nonOwnerRole}`).catch(() => {});
      await client.query(`DROP ROLE IF EXISTS ${nonOwnerRole}`).catch(() => {});
      client.release();
    }
    await app.close();
  });

  it("M05/M10: enforces Node --permission and Linux container sandbox against fs/net/child_process escape", async () => {
    const refused = await runInIsolatedOsProcess({ code: "throw new Error('must not run')" });
    expect(refused.ok).toBe(false);
    expect(refused.stderr).toBe("SANDBOX_TRUST_REQUIRED");
    const rejectedImage = await runInLinuxContainerSandbox({ code: "throw new Error('must not run')", image: "node:latest" });
    expect(rejectedImage.ok).toBe(false);
    expect(rejectedImage.stderr).toBe("SANDBOX_APPROVED_DIGEST_REQUIRED");
    const clean = await runInIsolatedOsProcess({
      trustedCode: true,
      code: "console.log(JSON.stringify({ hasDb: Boolean(process.env.DATABASE_URL), hasRedis: Boolean(process.env.REDIS_URL), hasSecret: Boolean(process.env.VIBRESS_ENCRYPTION_KEY), keys: Object.keys(process.env).length }))",
    });
    expect(clean.ok).toBe(true);
    const parsed = JSON.parse(clean.stdout) as { hasDb: boolean; hasRedis: boolean; hasSecret: boolean; keys: number };
    expect(parsed.hasDb).toBe(false);
    expect(parsed.hasRedis).toBe(false);
    expect(parsed.hasSecret).toBe(false);
    expect(parsed.keys).toBeLessThanOrEqual(1);

    // Adversarial fs write blocked by --permission
    const fsWriteEscape = await runInIsolatedOsProcess({
      trustedCode: true,
      code: "require('node:fs').writeFileSync('/tmp/vibress-escape.txt', 'pwn')",
    });
    expect(fsWriteEscape.ok).toBe(false);
    expect(fsWriteEscape.stderr).toContain("ERR_ACCESS_DENIED");

    // Adversarial fs read blocked by --permission
    const fsReadEscape = await runInIsolatedOsProcess({
      trustedCode: true,
      code: "require('node:fs').readFileSync('/etc/passwd', 'utf8')",
    });
    expect(fsReadEscape.ok).toBe(false);
    expect(fsReadEscape.stderr).toContain("ERR_ACCESS_DENIED");

    // Adversarial child_process spawn blocked by --permission
    const childEscape = await runInIsolatedOsProcess({
      trustedCode: true,
      code: "require('node:child_process').execSync('id')",
    });
    expect(childEscape.ok).toBe(false);
    expect(childEscape.stderr).toContain("ERR_ACCESS_DENIED");

    // Infinite loop killed by SIGKILL timeout
    const hung = await runInIsolatedOsProcess({
      trustedCode: true,
      code: "while(true){}",
      timeoutMs: 100,
    });
    expect(hung.ok).toBe(false);
    expect(hung.timedOut).toBe(true);

    // Resolve a local digest for the disposable CI fixture ONLY. Production never
    // resolves a mutable tag or auto-pulls; the operator must approve its digest.
    const previousImage = process.env.VIBRESS_SANDBOX_IMAGE;
    try {
      if (!previousImage) {
        execFileSync("docker", ["pull", "node:24-bookworm-slim"], { stdio: "pipe", timeout: 120000 });
        const digests: unknown = JSON.parse(execFileSync("docker", ["image", "inspect", "node:24-bookworm-slim", "--format", "{{json .RepoDigests}}"], { encoding: "utf8" }));
        if (!Array.isArray(digests)) throw new Error("Docker image has no repository digests");
        const digest = digests.find((value: unknown): value is string => typeof value === "string" && /^(?:docker\.io\/library\/)?node@sha256:[a-f0-9]{64}$/.test(value));
        if (!digest) throw new Error("Docker fixture digest unavailable");
        process.env.VIBRESS_SANDBOX_IMAGE = `node:24-bookworm-slim@${digest.split("@")[1]}`;
      }
      const containerOk = await runInLinuxContainerSandbox({
        code: "let writeErr=''; try{require('node:fs').writeFileSync('/tmp/x','1')}catch(e){writeErr=e.code}; console.log(JSON.stringify({uid:process.getuid?.(), writeErr}))",
      });
      expect(containerOk.ok).toBe(true);
      const cParsed = JSON.parse(containerOk.stdout) as { uid: number; writeErr: string };
      expect(cParsed.uid).toBe(65534);
      expect(cParsed.writeErr).toBe("ERR_ACCESS_DENIED");
      const stuck = await runInLinuxContainerSandbox({ code: "while(true){}", timeoutMs: 250 });
      expect(stuck.ok).toBe(false);

      // Output limit truncation
      const noisy = await runInLinuxContainerSandbox({
        code: "console.log('A'.repeat(2048))",
        maxOutputBytes: 256,
      });
      expect(noisy.ok).toBe(true);
      expect(noisy.stdout.length).toBeLessThanOrEqual(256);

      // Oversized code rejected before spawning Docker
      const tooLarge = await runInLinuxContainerSandbox({ code: "x".repeat(1_048_577) });
      expect(tooLarge.ok).toBe(false);
      expect(tooLarge.stderr).toBe("SANDBOX_CODE_TOO_LARGE");

      // Network isolation: no network interfaces / outbound connect fails
      const netEscape = await runInLinuxContainerSandbox({
        code: "const net = require('node:net'); const s = net.connect({ host: '1.1.1.1', port: 80 }); s.on('error', (e) => { console.log(e.code || 'ERR'); process.exit(0); });",
      });
      expect(netEscape.ok).toBe(true);
      expect(netEscape.stdout.length).toBeGreaterThan(0);

      // AbortSignal cancellation
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 150);
      const aborted = await runInLinuxContainerSandbox({ code: "while(true){}", timeoutMs: 5000, signal: ac.signal });
      expect(aborted.ok).toBe(false);
      expect(aborted.stderr).toBe("SANDBOX_CANCELLED");

      // Docker daemon failure fails closed with SANDBOX_CLEANUP_UNVERIFIED
      const prevDockerHost = process.env.DOCKER_HOST;
      try {
        process.env.DOCKER_HOST = "unix:///tmp/vibress-nonexistent-docker.sock";
        const daemonDown = await runInLinuxContainerSandbox({ code: "console.log(1)" });
        expect(daemonDown.ok).toBe(false);
        expect(daemonDown.stderr).toBe("SANDBOX_CLEANUP_UNVERIFIED");
      } finally {
        if (prevDockerHost === undefined) delete process.env.DOCKER_HOST;
        else process.env.DOCKER_HOST = prevDockerHost;
      }

      // Orphan cleanup helper succeeds and reports zero leaked disposable containers
      const orphanGc = await cleanupOrphanedSandboxContainers(0);
      expect(orphanGc.ok).toBe(true);
      const live = execFileSync("docker", ["ps", "--filter", "label=org.vibress.sandbox=disposable", "--format", "{{.Names}}"], { encoding: "utf8" });
      expect(live.trim()).toBe("");
    } finally {
      if (previousImage === undefined) delete process.env.VIBRESS_SANDBOX_IMAGE;
      else process.env.VIBRESS_SANDBOX_IMAGE = previousImage;
    }
  }, 150000);

  it("M11-E06: persists idempotent cloud usage metering in PG16 with advisory-lock concurrency safety", async () => {
    const r1 = await recordCloudUsageEventPg({
      pool,
      installationId: installId,
      applicationId: "crm-app",
      tenantId: "tenant-a",
      eventId: "pg-evt-1",
      units: 30,
      quotaUnits: 50,
      providerMode: "disposable-test",
    });
    expect(r1).toEqual({ status: "RECORDED", usedUnits: 30 });

    const dup = await recordCloudUsageEventPg({
      pool,
      installationId: installId,
      applicationId: "crm-app",
      tenantId: "tenant-a",
      eventId: "pg-evt-1",
      units: 30,
      quotaUnits: 50,
      providerMode: "disposable-test",
    });
    expect(dup).toEqual({ status: "DUPLICATE_IGNORED", usedUnits: 30 });

    // Concurrent race test: two simultaneous 15-unit charges against remaining 20 units (30+15+15=60 > 50)
    const [c1, c2] = await Promise.allSettled([
      recordCloudUsageEventPg({
        pool,
        installationId: installId,
        applicationId: "crm-app",
        tenantId: "tenant-a",
        eventId: "pg-evt-race-1",
        units: 15,
        quotaUnits: 50,
        providerMode: "disposable-test",
      }),
      recordCloudUsageEventPg({
        pool,
        installationId: installId,
        applicationId: "crm-app",
        tenantId: "tenant-a",
        eventId: "pg-evt-race-2",
        units: 15,
        quotaUnits: 50,
        providerMode: "disposable-test",
      }),
    ]);
    const fulfilled = [c1, c2].filter((r) => r.status === "fulfilled");
    const rejected = [c1, c2].filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
  });
});
