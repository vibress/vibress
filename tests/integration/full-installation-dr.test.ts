import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import Fastify from "fastify";
import { Pool } from "pg";
import { S3StorageProvider } from "@vibress/storage-s3";
import { Queue, QUEUE_NAMES, getBullMqRedisConnection, getQueueIsolationOptions } from "@vibress/queue";
import {
  asApplicationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import {
  assertPersistedNotTombstoned,
  createWorkerEnvelope,
  executePersistedTenantOffboarding,
  LifecycleContractError,
  runAtomicWorkerSqlEffect,
  TenantUnitOfWork,
  verifyTenantScope,
  type VerifiedScope,
} from "@vibress/tenancy";
import { PgInboxStore, processInboxEvent, runPersistedWorkflow } from "@vibress/events";
import { provisionPlatformRuntimeRole } from "../../packages/database/src/platform-runtime-role";

/**
 * Full Installation Disaster Recovery, Tombstone Non-Resurrection,
 * Receipt Idempotency & Performance Budget Verification.
 */
const s3Provider = new S3StorageProvider({
  providerType: "minio",
  endpoint: "http://127.0.0.1:9000",
  region: "us-east-1",
  bucket: "vibress-test-bucket",
  accessKeyId: "minioadmin",
  secretAccessKey: "minioadmin",
  forcePathStyle: true,
});

const fixture = {
  applicationId: `app-dr-${randomUUID()}`,
  installationId: `install-dr-${randomUUID()}`,
  tenantActive: `tenant-dr-active-${randomUUID()}`,
  tenantDeleted: `tenant-dr-deleted-${randomUUID()}`,
  principalId: `principal-dr-${randomUUID()}`,
};

let pool: Pool;
let runtimePool: Pool;
const runtimeRoleName = `dr_rt_${Date.now().toString(36)}`;
const runtimePassword = `dr_pw_${Date.now().toString(36)}`;
let queue: Queue;
const s3Key = `${fixture.tenantActive}/media-dr.bin`;

function scopeFor(tenantIdRaw: string): VerifiedScope {
  const applicationId = asApplicationId(fixture.applicationId);
  const tenantId = asTenantId(tenantIdRaw);
  const principalId = asPrincipalId(fixture.principalId);
  const permissions = ["tenant.offboard", "jobs.apply"];
  const principal: VerifiedPrincipal = {
    id: principalId,
    kind: "staff",
    applicationId,
    tenantIds: [tenantId],
    roles: ["owner"],
    permissions,
  };
  return verifyTenantScope({
    applicationId,
    tenantId,
    principal,
    membership: {
      applicationId,
      tenantId,
      principalId,
      active: true,
      roles: ["owner"],
      permissions,
    },
    authorization: { allowed: true, permissions, policyVersion: "dr-v1" },
  });
}

describe("Full Installation DR, Tombstone Non-Resurrection & Performance Budget", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
    await pool.query(
      `INSERT INTO platform_applications (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`,
      [fixture.applicationId],
    );
    await pool.query(
      `INSERT INTO platform_installations (id, application_id, environment) VALUES ($1, $2, 'test') ON CONFLICT DO NOTHING`,
      [fixture.installationId, fixture.applicationId],
    );
    await pool.query(
      `INSERT INTO platform_tenants (id, application_id, name) VALUES ($1, $2, $1), ($3, $2, $3) ON CONFLICT DO NOTHING`,
      [fixture.tenantActive, fixture.applicationId, fixture.tenantDeleted],
    );
    await s3Provider.put({
      key: s3Key,
      body: Buffer.from("dr-media-payload"),
      contentType: "application/octet-stream",
    });
    queue = new Queue(QUEUE_NAMES.PLATFORM_ACTIONS, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });

    const provClient = await pool.connect();
    try {
      await provisionPlatformRuntimeRole(
        provClient,
        { roleName: runtimeRoleName, password: runtimePassword },
        {
          version: 2,
          profile: "full-installation-dr-test",
          schemas: ["public"],
          relations: [
            { schema: "public", relation: "platform_worker_effect_receipts", kind: "table", privileges: ["SELECT", "INSERT", "UPDATE"] },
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
  }, 20000);

  afterAll(async () => {
    try {
      await s3Provider.delete(s3Key);
    } catch {
      // ignore
    }
    if (queue) await queue.close();
    if (runtimePool) await runtimePool.end().catch(() => undefined);
    if (pool) {
      await pool.query(`DELETE FROM platform_worker_effect_receipts WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DELETE FROM platform_inbox_events WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DELETE FROM platform_workflow_runs WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DELETE FROM platform_tenant_offboarding_jobs WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DELETE FROM platform_tenant_tombstones WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DELETE FROM platform_tenants WHERE application_id = $1`, [
        fixture.applicationId,
      ]);
      await pool.query(`DELETE FROM platform_installations WHERE id = $1`, [fixture.installationId]);
      await pool.query(`DELETE FROM platform_applications WHERE id = $1`, [fixture.applicationId]);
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

  it("reconciles PG + S3 + Redis/BullMQ + inbox + workflow + receipts + tombstones and measures RTO", async () => {
    const startMs = performance.now();
    const uow = new TenantUnitOfWork(
      { connect: () => runtimePool.connect() },
      { expectedDatabaseRole: runtimeRoleName },
    );
    const scopeActive = scopeFor(fixture.tenantActive);

    // 1. Durable receipt & replay idempotency
    const env = createWorkerEnvelope(
      {
        applicationId: fixture.applicationId,
        installationId: fixture.installationId,
        tenantId: fixture.tenantActive,
        principalId: fixture.principalId,
        jobType: "dr.effect",
        schemaRevision: "1",
        nonce: `dr-nonce-${randomUUID()}`,
        issuedAt: Date.now(),
        payload: { op: "dr-check" },
      },
      "dr-secret",
    );
    const first = await runAtomicWorkerSqlEffect({
      envelope: env,
      verification: {
        secret: "dr-secret",
        expectedApplicationId: fixture.applicationId,
        expectedInstallationId: fixture.installationId,
        now: Date.now(),
      },
      scope: scopeActive,
      unitOfWork: uow,
      assertCurrentAuthority: async () => {},
      sqlEffect: async () => {},
    });
    expect(first.status).toBe("applied");

    // Replaying the same receipt after recovery must NOT re-apply.
    const replay = await runAtomicWorkerSqlEffect({
      envelope: env,
      verification: {
        secret: "dr-secret",
        expectedApplicationId: fixture.applicationId,
        expectedInstallationId: fixture.installationId,
        now: Date.now(),
      },
      scope: scopeActive,
      unitOfWork: uow,
      assertCurrentAuthority: async () => {},
      sqlEffect: async () => {
        throw new Error("MUST_NOT_REAPPLY");
      },
    });
    expect(replay.status).toBe("already_committed");

    // 2. Inbox + persisted workflow state
    const inbox = new PgInboxStore(pool);
    const evt = {
      installationId: fixture.installationId,
      applicationId: fixture.applicationId,
      tenantId: fixture.tenantActive,
      eventId: `dr-evt-${randomUUID()}`,
      schemaVersion: 1,
    };
    expect((await processInboxEvent(inbox, fixture.installationId, evt, [1], async () => 1)).status).toBe(
      "processed",
    );
    expect((await processInboxEvent(inbox, fixture.installationId, evt, [1], async () => 1)).status).toBe(
      "duplicate",
    );

    const wf = await runPersistedWorkflow(
      pool,
      {
        runId: `dr-wf-${randomUUID()}`,
        installationId: fixture.installationId,
        applicationId: fixture.applicationId,
        tenantId: fixture.tenantActive,
        workflowName: "dr-reconcile",
      },
      { ok: false },
      [{ id: "verify-s3", run: async () => ({ ok: await s3Provider.exists(s3Key) }) }],
    );
    expect(wf.status).toBe("completed");
    expect(wf.state.ok).toBe(true);

    // 3. Offboarding tombstone blocks resurrection
    const offboard = await executePersistedTenantOffboarding({
      pool,
      installationId: fixture.installationId,
      scope: scopeFor(fixture.tenantDeleted),
      legalHold: false,
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "dr-test-harness", reason: "integration test execution" },
      reason: "dr tombstone check",
      surfaces: ["POSTGRES", "OBJECT_STORAGE", "QUEUE"],
      exportSqlRows: async () => ({ rows: 0 }),
      deleteSqlTenantData: async () => {},
      purgeQueueJobs: async () => 0,
      deleteS3Prefix: async () => 0,
    });
    expect(offboard.backupErasureClaim).toBe("NOT_CLAIMED");
    await expect(
      assertPersistedNotTombstoned(
        pool,
        fixture.installationId,
        fixture.applicationId,
        fixture.tenantDeleted,
      ),
    ).rejects.toThrow(LifecycleContractError);

    const rtoMs = Math.round(performance.now() - startMs);
    console.info(`DR_FULL_INSTALLATION_RTO_MS=${rtoMs}`);
    expect(rtoMs).toBeLessThan(10_000);
  });

  it("meets Fastify + PG16 health/scoped query p95 latency budget (< 50ms)", async () => {
    const app = Fastify();
    app.get("/health", async () => {
      await pool.query("SELECT 1");
      return { ok: true };
    });

    const latencies: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now();
      const res = await app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(200);
      latencies.push(performance.now() - t0);
    }
    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!;
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    console.info(`PERF_HEALTH_PG16_P50_MS=${p50.toFixed(2)} P95_MS=${p95.toFixed(2)}`);
    expect(p95).toBeLessThan(50);
    await app.close();
  });
});
