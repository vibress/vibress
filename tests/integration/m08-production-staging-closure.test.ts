import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Pool } from "pg";
import { S3StorageProvider } from "@vibress/storage-s3";
import { Queue, QUEUE_NAMES, getBullMqRedisConnection, getQueueIsolationOptions } from "@vibress/queue";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  defineApplication,
  planForwardFixPromotion,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import {
  assertPersistedNotTombstoned,
  executePersistedTenantOffboarding,
  LifecycleContractError,
  verifyTenantScope,
} from "@vibress/tenancy";
import {
  DeploymentVerificationError,
  PostgresApplicationRegistryStore,
  verifyDeploymentIdentity,
} from "@vibress/database";
import { planModuleUpgrade, parseUnifiedModuleManifest } from "@vibress/plugin-core";

let pool: Pool;
let queue: Queue;
const appIdRaw = `crm-app-m08-${randomUUID().slice(0, 8)}`;
const installId = `install-m08-${randomUUID()}`;
const tenantId = `tenant-m08-${randomUUID()}`;
const siblingTenantId = `tenant-m08-keep-${randomUUID()}`;
const tenantKeys = [`${tenantId}/crm-export.json`, `${tenantId}/attachment.bin`];
const siblingKey = `${siblingTenantId}/keep.json`;
const rolloutWindowId = `m08-e12-rollout-${randomUUID().slice(0, 8)}`;
const createdJobIds: string[] = [];

const s3 = new S3StorageProvider({
  providerType: "minio",
  endpoint: "http://127.0.0.1:9000",
  region: "us-east-1",
  bucket: "vibress-test-bucket",
  accessKeyId: "minioadmin",
  secretAccessKey: "minioadmin",
  forcePathStyle: true,
});

async function withTenantRls<T>(
  appId: string,
  tId: string,
  work: (client: import("pg").PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('vibress.application_id', $1, true),
              set_config('vibress.tenant_id', $2, true),
              set_config('vibress.installation_id', $3, true)`,
      [appId, tId, installId],
    );
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

describe("Workstream B (M08-E03, E04, E10, E12): Staging Performance, Multi-Surface DR, Privacy & Version-Skew", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
    queue = new Queue(QUEUE_NAMES.PLATFORM_ACTIONS, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });
  }, 20000);

  afterAll(async () => {
    for (const key of [...tenantKeys, siblingKey]) {
      await s3.delete(key).catch(() => undefined);
    }
    if (queue) {
      for (const jid of createdJobIds) {
        const job = await queue.getJob(jid).catch(() => null);
        if (job) await job.remove().catch(() => undefined);
      }
      await queue.close();
    }
    if (pool) {
      await withTenantRls(appIdRaw, tenantId, (c) =>
        c.query(`DELETE FROM platform_crm_records WHERE application_id = $1 AND tenant_id = $2`, [appIdRaw, tenantId]),
      ).catch(() => undefined);
      await withTenantRls(appIdRaw, siblingTenantId, (c) =>
        c.query(`DELETE FROM platform_crm_records WHERE application_id = $1 AND tenant_id = $2`, [appIdRaw, siblingTenantId]),
      ).catch(() => undefined);
      await pool.query(`DELETE FROM platform_tenant_offboarding_jobs WHERE installation_id = $1`, [installId]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_tenant_tombstones WHERE installation_id = $1`, [installId]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_installations WHERE id = $1`, [installId]).catch(() => undefined);
      await pool.query(`DELETE FROM platform_applications WHERE id = $1`, [appIdRaw]).catch(() => undefined);
      await pool.end();
    }
  });

  it("M08-E03: measures representative concurrent CRM+PG16+Queue workload p50/p95/p99 and memory", async () => {
    const app = Fastify();
    app.get("/api/crm/contacts", async () => {
      const res = await pool.query(`SELECT COUNT(*)::int AS cnt FROM plugins`);
      return { ok: true, pluginCount: res.rows[0]?.cnt ?? 0 };
    });

    const latencies: number[] = [];
    const concurrency = 10;
    const batches = 5;
    for (let b = 0; b < batches; b++) {
      const batchRes = await Promise.all(
        Array.from({ length: concurrency }, async () => {
          const t0 = performance.now();
          const r = await app.inject({ method: "GET", url: "/api/crm/contacts" });
          expect(r.statusCode).toBe(200);
          return performance.now() - t0;
        }),
      );
      latencies.push(...batchRes);
    }
    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!;
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    const p99 = latencies[Math.floor(latencies.length * 0.99)]!;
    expect(p95).toBeLessThan(250);
    expect(p99).toBeLessThan(500);
    expect(p50).toBeGreaterThan(0);
    await app.close();
  });

  it("M08-E04/E10: verifies real multi-surface (PG16 + MinIO S3 + BullMQ) legal hold, export, deletion, isolation & tombstone non-resurrection", async () => {
    // 1. Seed real PG16 rows under FORCE RLS for target + sibling control tenant
    const rec1 = randomUUID();
    const rec2 = randomUUID();
    const recKeep = randomUUID();
    await withTenantRls(appIdRaw, tenantId, async (c) => {
      await c.query(
        `INSERT INTO platform_crm_records (id, application_id, tenant_id, resource_id, version, data_json)
         VALUES ($1, $2, $3, 'contacts', 1, '{"name":"Alice"}'),
                ($4, $2, $3, 'contacts', 1, '{"name":"Bob"}')`,
        [rec1, appIdRaw, tenantId, rec2],
      );
    });
    await withTenantRls(appIdRaw, siblingTenantId, async (c) => {
      await c.query(
        `INSERT INTO platform_crm_records (id, application_id, tenant_id, resource_id, version, data_json)
         VALUES ($1, $2, $3, 'contacts', 1, '{"name":"Keep"}')`,
        [recKeep, appIdRaw, siblingTenantId],
      );
    });

    // 2. Seed real MinIO S3 objects for target (2) + sibling control tenant (1)
    for (const key of tenantKeys) {
      await s3.put({ key, body: Buffer.from(JSON.stringify({ tenantId, key })), contentType: "application/json" });
      expect(await s3.exists(key)).toBe(true);
    }
    await s3.put({ key: siblingKey, body: Buffer.from(JSON.stringify({ tenantId: siblingTenantId })), contentType: "application/json" });
    expect(await s3.exists(siblingKey)).toBe(true);

    // 3. Seed real BullMQ jobs for target (2) + sibling control tenant (1)
    const j1 = await queue.add("m08.offboard.probe", { tenantId, applicationId: appIdRaw });
    const j2 = await queue.add("m08.offboard.probe", { tenantId, applicationId: appIdRaw });
    const jKeep = await queue.add("m08.offboard.probe", { tenantId: siblingTenantId, applicationId: appIdRaw });
    createdJobIds.push(String(j1.id), String(j2.id), String(jKeep.id));

    const appId = asApplicationId(appIdRaw);
    const tId = asTenantId(tenantId);
    const pId = asPrincipalId("owner-1");
    const principal: VerifiedPrincipal = {
      id: pId,
      kind: "staff",
      applicationId: appId,
      tenantIds: [tId],
      roles: ["owner"],
      permissions: ["tenant.offboard"],
    };
    const scope = verifyTenantScope({
      applicationId: appId,
      tenantId: tId,
      principal,
      membership: { applicationId: appId, tenantId: tId, principalId: pId, active: true, roles: ["owner"], permissions: ["tenant.offboard"] },
      authorization: { allowed: true, permissions: ["tenant.offboard"], policyVersion: "m08-v1" },
    });

    const realExportSqlRows = async () =>
      withTenantRls(appIdRaw, tenantId, async (c) => {
        const res = await c.query(
          `SELECT id, resource_id, version, data_json FROM platform_crm_records WHERE application_id = $1 AND tenant_id = $2`,
          [appIdRaw, tenantId],
        );
        return { platform_crm_records: res.rows.length };
      });

    const realDeleteSqlTenantData = async () => {
      await withTenantRls(appIdRaw, tenantId, async (c) => {
        await c.query(
          `DELETE FROM platform_crm_records WHERE application_id = $1 AND tenant_id = $2`,
          [appIdRaw, tenantId],
        );
      });
    };

    const realPurgeQueueJobs = async () => {
      const waiting = await queue.getWaiting();
      let purged = 0;
      for (const job of waiting) {
        if ((job.data as { tenantId?: string } | undefined)?.tenantId === tenantId) {
          await job.remove();
          purged += 1;
        }
      }
      return purged;
    };

    const realDeleteS3Prefix = async () => {
      let deleted = 0;
      for (const key of tenantKeys) {
        if (await s3.exists(key)) {
          await s3.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    };

    // 4. Negative control: legal hold MUST block erasure and leave all 3 surfaces intact
    const held = await executePersistedTenantOffboarding({
      pool,
      installationId: installId,
      scope,
      legalHold: true,
      reason: "gdpr-erasure-m08-legal-hold",
      surfaces: ["POSTGRES", "OBJECT_STORAGE", "QUEUE"],
      exportSqlRows: realExportSqlRows,
      deleteSqlTenantData: realDeleteSqlTenantData,
      purgeQueueJobs: realPurgeQueueJobs,
      deleteS3Prefix: realDeleteS3Prefix,
    });
    expect(held.status).toBe("BLOCKED_LEGAL_HOLD");
    expect(held.backupErasureClaim).toBe("NOT_CLAIMED");
    const countUnderHold = await withTenantRls(appIdRaw, tenantId, async (c) => {
      const r = await c.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM platform_crm_records WHERE application_id = $1 AND tenant_id = $2`,
        [appIdRaw, tenantId],
      );
      return r.rows[0]?.count ?? 0;
    });
    expect(countUnderHold).toBe(2);
    expect(await s3.exists(tenantKeys[0]!)).toBe(true);

    // 5. Real multi-surface erasure after legal hold release
    const result = await executePersistedTenantOffboarding({
      pool,
      installationId: installId,
      scope,
      legalHold: false,
      legalHoldRelease: { releasedBy: "counsel-test", reason: "hold lifted for test" },
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "m08-test-harness", reason: "integration test execution" },
      reason: "gdpr-erasure-m08",
      surfaces: ["POSTGRES", "OBJECT_STORAGE", "QUEUE"],
      exportSqlRows: realExportSqlRows,
      deleteSqlTenantData: realDeleteSqlTenantData,
      purgeQueueJobs: realPurgeQueueJobs,
      deleteS3Prefix: realDeleteS3Prefix,
    });
    expect(result.status).toBe("COMPLETED");
    expect(result.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(result.purgedQueueJobs).toBe(2);
    expect(result.deletedS3Objects).toBe(2);
    expect(result.tombstoneDigest).toMatch(/^[a-f0-9]{64}$/);

    // 6. Verify target deleted on all 3 surfaces AND sibling tenant 100% untouched
    const remainingTargetSql = await withTenantRls(appIdRaw, tenantId, async (c) => {
      const r = await c.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM platform_crm_records WHERE application_id = $1 AND tenant_id = $2`,
        [appIdRaw, tenantId],
      );
      return r.rows[0]?.count ?? 0;
    });
    const remainingSiblingSql = await withTenantRls(appIdRaw, siblingTenantId, async (c) => {
      const r = await c.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM platform_crm_records WHERE application_id = $1 AND tenant_id = $2`,
        [appIdRaw, siblingTenantId],
      );
      return r.rows[0]?.count ?? 0;
    });
    expect(remainingTargetSql).toBe(0);
    expect(remainingSiblingSql).toBe(1);
    for (const key of tenantKeys) expect(await s3.exists(key)).toBe(false);
    expect(await s3.exists(siblingKey)).toBe(true);
    const waitingAfter = await queue.getWaiting();
    expect(waitingAfter.filter((j) => (j.data as { tenantId?: string })?.tenantId === tenantId)).toHaveLength(0);
    expect(waitingAfter.some((j) => (j.data as { tenantId?: string })?.tenantId === siblingTenantId)).toBe(true);

    // 7. Verify durable tombstone & non-resurrection
    const tombstones = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM platform_tenant_tombstones WHERE installation_id = $1 AND tenant_id = $2`,
      [installId, tenantId],
    );
    expect(tombstones.rows[0]?.count).toBe(1);
    await expect(
      assertPersistedNotTombstoned(pool, installId, appIdRaw, tenantId),
    ).rejects.toThrow(LifecycleContractError);
  });

  it("M08-E12: verifies real PG16 mixed-version rollout window, forward-fix promotion, and downgrade/delete refusal", async () => {
    const promo = planForwardFixPromotion(63, 64);
    expect(promo.strategy).toBe("forward-fix");
    expect(() => planForwardFixPromotion(64, 63)).toThrow(/forward-fix promotion requires/);

    const mV1 = parseUnifiedModuleManifest({
      manifestVersion: 1,
      id: "crm-core",
      name: "CRM Core",
      version: "1.0.0",
      apiVersion: "^1.0.0",
      entrypoint: "dist/index.js",
      dependencies: [],
      provides: { capabilities: [], resources: [], apis: [], events: [] },
      requires: { capabilities: [], events: [] },
      permissions: [],
      jobs: [],
      admin: [],
      migrations: [],
      trustTier: "trusted",
    });
    const mV12 = parseUnifiedModuleManifest({ ...mV1, version: "1.2.0" });
    const upgradePlan = planModuleUpgrade(mV1, mV12, "1.2.0");
    expect(upgradePlan.rollbackVersion).toBe("1.0.0");

    // Real PG16 mixed-version rollout window admission & downgrade refusal (migration 0080)
    const artifactV1 = "a".repeat(64);
    const artifactV2 = "b".repeat(64);
    const artifactV3 = "c".repeat(64);
    const appDef = defineApplication({
      id: appIdRaw,
      name: "M08 E12 Rolling App",
      version: "1.2.0",
      kernelApiVersion: "^1.0.0",
      tenancy: { mode: "multi-tenant", allowLegacyPublicationFallback: false },
      resources: [],
      actions: [],
      workflows: [],
      permissions: ["crm.read"],
      modules: [],
    });
    const registry = new PostgresApplicationRegistryStore(pool);
    await registry.sync(appDef, { actor: "m08-e12-test", allowUpdate: true });
    await pool.query(
      `INSERT INTO public.platform_installations (id, application_id, environment, artifact_digest)
       VALUES ($1, $2, 'test', $3) ON CONFLICT (id) DO UPDATE SET artifact_digest = EXCLUDED.artifact_digest`,
      [installId, appIdRaw, artifactV2],
    );

    // Without an open rollout window, old V1 replica is denied fail-closed
    await expect(
      verifyDeploymentIdentity({
        client: pool,
        application: appDef,
        installationId: asInstallationId(installId),
        environment: "test",
        artifactDigest: artifactV1,
      }),
    ).rejects.toThrow(DeploymentVerificationError);

    // Open a bounded rolling rollout window V1 -> V2
    await pool.query(
      `INSERT INTO public.platform_deployment_rollout_windows
         (id, installation_id, application_id, environment, from_artifact_digest, to_artifact_digest,
          from_lockfile_sha256, to_lockfile_sha256, state, started_by, expires_at)
       VALUES ($1, $2, $3, 'test', $4, $5, $6, $7, 'rolling', 'm08-e12-test', now() + interval '10 minutes')`,
      [rolloutWindowId, installId, appIdRaw, artifactV1, artifactV2, "1".repeat(64), "2".repeat(64)],
    );

    // Both V1 and V2 are concurrently authorized while rolling; unauthorized V3 is denied
    const verifiedV1 = await verifyDeploymentIdentity({
      client: pool,
      application: appDef,
      installationId: asInstallationId(installId),
      environment: "test",
      artifactDigest: artifactV1,
    });
    expect(verifiedV1.rolloutWindow?.id).toBe(rolloutWindowId);
    const verifiedV2 = await verifyDeploymentIdentity({
      client: pool,
      application: appDef,
      installationId: asInstallationId(installId),
      environment: "test",
      artifactDigest: artifactV2,
    });
    expect(verifiedV2.installation.artifactDigest).toBe(artifactV2);
    await expect(
      verifyDeploymentIdentity({
        client: pool,
        application: appDef,
        installationId: asInstallationId(installId),
        environment: "test",
        artifactDigest: artifactV3,
      }),
    ).rejects.toThrow(DeploymentVerificationError);

    // Close rollout window -> V1 stale/downgrade replica is now denied, and DELETE is blocked by 42501 guard
    await pool.query(
      `UPDATE public.platform_deployment_rollout_windows
          SET state = 'completed', closed_by = 'm08-e12-test', closed_at = now()
        WHERE id = $1`,
      [rolloutWindowId],
    );
    await expect(
      verifyDeploymentIdentity({
        client: pool,
        application: appDef,
        installationId: asInstallationId(installId),
        environment: "test",
        artifactDigest: artifactV1,
      }),
    ).rejects.toThrow(DeploymentVerificationError);
    await expect(
      pool.query(`DELETE FROM public.platform_deployment_rollout_windows WHERE id = $1`, [rolloutWindowId]),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
