import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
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
  AtomicWorkerEffectError,
  TenantUnitOfWork,
  createSigningKeyRegistry,
  createWorkerEnvelope,
  pruneExpiredWorkerReceipts,
  verifyTenantScope,
  type MembershipRecord,
  type ScopedTransaction,
  type VerifiedScope,
  type WorkerEnvelope,
} from "@vibress/tenancy";
import { PlatformActionWorker } from "../../apps/worker/src/processors/platform-action-worker";
import { provisionPlatformRuntimeRole } from "../../packages/database/src/platform-runtime-role";

/**
 * M02 Track B Probe 8 + Track A Scenario 17/20:
 * Real PostgreSQL 16 + Redis 7 + BullMQ proof of:
 *   API (TenantUnitOfWork + Transactional Outbox) -> Relay -> BullMQ -> Worker
 * with server-derived installation/application/tenant/principal identity,
 * transaction-bound authority fence, key rotation, and receipt retention.
 */

const SECRET_V1 = "m02-probe8-signing-key-v1";
const SECRET_V2 = "m02-probe8-signing-key-v2";
const QUEUE_NAME = QUEUE_NAMES.PLATFORM_ACTIONS;

const fixture = {
  applicationId: `app-m02p8-${randomUUID()}`,
  installationId: `install-m02p8-${randomUUID()}`,
  tenantA: `tenant-a-${randomUUID()}`,
  tenantB: `tenant-b-${randomUUID()}`,
  principalId: `principal-m02p8-${randomUUID()}`,
};

let pool: Pool;
let runtimePool: Pool;
const runtimeRoleName = `m02p8_rt_${Date.now().toString(36)}`;
const runtimePassword = `m02p8_pw_${Date.now().toString(36)}`;
let unitOfWork: TenantUnitOfWork;
let queue: Queue<PlatformActionQueueJob>;
let events: QueueEvents;
const workers: PlatformActionWorker[] = [];

function scopeFor(tenantIdRaw: string): VerifiedScope {
  const applicationId = asApplicationId(fixture.applicationId);
  const tenantId = asTenantId(tenantIdRaw);
  const principalId = asPrincipalId(fixture.principalId);
  const permissions = ["jobs.apply"];
  const principal: VerifiedPrincipal = {
    id: principalId,
    kind: "staff",
    applicationId,
    tenantIds: [tenantId],
    roles: ["admin"],
    permissions,
  };
  const membership: MembershipRecord = {
    applicationId,
    tenantId,
    principalId,
    active: true,
    roles: ["admin"],
    permissions,
  };
  return verifyTenantScope({
    principal,
    applicationId,
    tenantId,
    membership,
    authorization: { allowed: true, permissions, policyVersion: "m02-probe8-v1" },
  });
}

async function relayNextOutboxToBullMq(targetEventId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const res = await client.query<{ id: string; payload: { envelope: WorkerEnvelope } }>(
      `SELECT id, payload
         FROM outbox_events
        WHERE id = $1 AND status = 'pending'
        FOR UPDATE SKIP LOCKED`,
      [targetEventId],
    );
    if (res.rows.length === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    const row = res.rows[0]!;
    const env = row.payload.envelope;
    await queue.add(
      env.jobType,
      { envelope: env },
      {
        jobId: platformActionJobId({
          installationId: env.installationId,
          applicationId: env.applicationId,
          tenantId: env.tenantId,
          nonce: env.nonce,
        }),
      },
    );
    await client.query(
      `UPDATE outbox_events SET status = 'published', published_at = NOW() WHERE id = $1`,
      [row.id],
    );
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

describe("M02 Probe 8: API -> Outbox -> BullMQ -> Worker concurrent authorization", () => {
  const keyRegistry = createSigningKeyRegistry([
    {
      keyId: "k1",
      installationId: fixture.installationId,
      secret: SECRET_V1,
      status: "grace",
    },
    {
      keyId: "k2",
      installationId: fixture.installationId,
      secret: SECRET_V2,
      status: "active",
    },
  ]);

  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS m02_probe8_authority (
        application_id text NOT NULL,
        tenant_id text NOT NULL,
        principal_id text NOT NULL,
        active boolean NOT NULL,
        membership_version integer NOT NULL,
        PRIMARY KEY (application_id, tenant_id, principal_id)
      );
      CREATE TABLE IF NOT EXISTS m02_probe8_effects (
        id serial PRIMARY KEY,
        tenant_id text NOT NULL,
        nonce text NOT NULL UNIQUE
      );
    `);

    await pool.query(
      `INSERT INTO platform_applications (id, name) VALUES ($1, $1)
       ON CONFLICT (id) DO NOTHING`,
      [fixture.applicationId],
    );
    await pool.query(
      `INSERT INTO platform_installations (id, application_id, environment)
       VALUES ($1, $2, 'test') ON CONFLICT (id) DO NOTHING`,
      [fixture.installationId, fixture.applicationId],
    );
    await pool.query(
      `INSERT INTO platform_tenants (id, application_id, name)
       VALUES ($1, $2, $1), ($3, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [fixture.tenantA, fixture.applicationId, fixture.tenantB],
    );
    await pool.query(
      `INSERT INTO platform_memberships
         (application_id, tenant_id, principal_id, active, roles, permissions)
       VALUES ($1, $2, $4, true, ARRAY['admin'], ARRAY['jobs.apply']),
              ($1, $3, $4, true, ARRAY['admin'], ARRAY['jobs.apply'])
       ON CONFLICT (application_id, tenant_id, principal_id) DO NOTHING`,
      [fixture.applicationId, fixture.tenantA, fixture.tenantB, fixture.principalId],
    );

    await pool.query(
      `INSERT INTO m02_probe8_authority
         (application_id, tenant_id, principal_id, active, membership_version)
       VALUES ($1, $2, $3, true, 1), ($1, $4, $3, true, 1)
       ON CONFLICT (application_id, tenant_id, principal_id)
       DO UPDATE SET active = true, membership_version = 1`,
      [fixture.applicationId, fixture.tenantA, fixture.principalId, fixture.tenantB],
    );

    const provClient = await pool.connect();
    try {
      await provisionPlatformRuntimeRole(
        provClient,
        { roleName: runtimeRoleName, password: runtimePassword },
        {
          version: 2,
          profile: "m02-probe8-test",
          schemas: ["public"],
          relations: [
            { schema: "public", relation: "outbox_events", kind: "table", privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
            { schema: "public", relation: "platform_worker_effect_receipts", kind: "table", privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
            { schema: "public", relation: "m02_probe8_authority", kind: "table", privileges: ["SELECT"] },
            { schema: "public", relation: "m02_probe8_effects", kind: "table", privileges: ["SELECT", "INSERT"] },
          ],
          sequences: [
            { schema: "public", sequence: "m02_probe8_effects_id_seq", privileges: ["USAGE", "SELECT"] },
          ],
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

    unitOfWork = new TenantUnitOfWork(
      { connect: () => runtimePool.connect() },
      {
        expectedDatabaseRole: runtimeRoleName,
        installationId: asInstallationId(fixture.installationId),
      },
    );

    const connection = getBullMqRedisConnection();
    const isolation = getQueueIsolationOptions();
    queue = new Queue<PlatformActionQueueJob>(QUEUE_NAME, { connection, ...isolation });
    events = new QueueEvents(QUEUE_NAME, { connection, ...isolation });
    await events.waitUntilReady();

    const worker = new PlatformActionWorker({
      concurrency: 2,
      verification: {
        keyRegistry,
        expectedApplicationId: fixture.applicationId,
        expectedInstallationId: fixture.installationId,
        now: Date.now(),
        maxAgeSeconds: 300,
      },
      principals: {
        async resolve({ applicationId, principalId }) {
          if (
            applicationId !== fixture.applicationId ||
            principalId !== fixture.principalId
          ) {
            return null;
          }
          return {
            id: asPrincipalId(principalId),
            kind: "staff",
            applicationId: asApplicationId(applicationId),
            tenantIds: [asTenantId(fixture.tenantA), asTenantId(fixture.tenantB)],
            roles: ["admin"],
            permissions: ["jobs.apply"],
          };
        },
      },
      memberships: {
        async resolve(principalId, applicationId, tenantId) {
          const res = await pool.query<{ active: boolean }>(
            `SELECT active FROM m02_probe8_authority
              WHERE application_id = $1 AND tenant_id = $2 AND principal_id = $3`,
            [applicationId, tenantId, principalId],
          );
          const row = res.rows[0];
          if (!row) return null;
          return {
            applicationId: asApplicationId(applicationId),
            tenantId: asTenantId(tenantId),
            principalId: asPrincipalId(principalId),
            active: row.active,
            roles: ["admin"],
            permissions: ["jobs.apply"],
          };
        },
      },
      unitOfWork,
      policyVersion: "m02-probe8-v1",
      assertCurrentAuthority: async (tx: ScopedTransaction, env: WorkerEnvelope) => {
        const expectedVersion = (env.payload as { membershipVersion: number }).membershipVersion;
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `${env.applicationId}:${env.tenantId}:${env.principalId}`,
        ]);
        const res = await tx.query<{ active: boolean; membership_version: number }>(
          `SELECT active, membership_version FROM m02_probe8_authority
            WHERE application_id = $1 AND tenant_id = $2 AND principal_id = $3`,
          [env.applicationId, env.tenantId, env.principalId],
        );
        const row = res.rows[0];
        if (!row || !row.active || row.membership_version !== expectedVersion) {
          throw new Error("STALE_AUTHORITY");
        }
      },
      handlers: {
        "crm.record.sync": async ({ transaction, envelope }) => {
          await transaction.query(
            `INSERT INTO m02_probe8_effects (tenant_id, nonce) VALUES ($1, $2)`,
            [envelope.tenantId, envelope.nonce],
          );
        },
      },
    });
    await worker.start();
    workers.push(worker);
  }, 30000);

  afterAll(async () => {
    for (const w of workers) await w.stop();
    if (events) await events.close();
    if (queue) await queue.close();
    if (runtimePool) await runtimePool.end().catch(() => undefined);
    if (pool) {
      await pool.query(
        `DELETE FROM platform_worker_effect_receipts WHERE installation_id = $1`,
        [fixture.installationId],
      );
      await pool.query(`DELETE FROM outbox_events WHERE event_type = 'crm.record.sync'`);
      await pool.query(`DROP TABLE IF EXISTS m02_probe8_effects, m02_probe8_authority`);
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

  it("propagates server-derived identity from API transaction -> outbox -> BullMQ -> Worker receipt", async () => {
    const scope = scopeFor(fixture.tenantA);
    const nonce = `nonce-ok-${randomUUID()}`;
    const eventId = randomUUID();
    const envelope = createWorkerEnvelope(
      {
        applicationId: fixture.applicationId,
        installationId: fixture.installationId,
        tenantId: fixture.tenantA,
        principalId: fixture.principalId,
        jobType: "crm.record.sync",
        schemaRevision: "1",
        nonce,
        issuedAt: Date.now(),
        keyId: "k2",
        payload: { membershipVersion: 1, recordId: "rec-1" },
      },
      SECRET_V2,
    );

    await unitOfWork.run(scope, async (tx) => {
      await tx.query(
        `INSERT INTO outbox_events (id, event_type, payload, status)
         VALUES ($1, 'crm.record.sync', $2::jsonb, 'pending')`,
        [eventId, JSON.stringify({ envelope })],
      );
    });

    const relayed = await relayNextOutboxToBullMq(eventId);
    expect(relayed).toBe(true);

    const jobId = platformActionJobId({
      installationId: fixture.installationId,
      applicationId: fixture.applicationId,
      tenantId: fixture.tenantA,
      nonce,
    });
    const job = await queue.getJob(jobId);
    expect(job).toBeDefined();
    await job!.waitUntilFinished(events, 15_000);

    const effects = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM m02_probe8_effects WHERE nonce = $1`,
      [nonce],
    );
    expect(effects.rows[0]?.count).toBe(1);
    const receipts = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM platform_worker_effect_receipts
        WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3 AND nonce = $4`,
      [fixture.installationId, fixture.applicationId, fixture.tenantA, nonce],
    );
    expect(receipts.rows[0]?.count).toBe(1);
  });

  it("rolls back outbox event when API transaction fails before commit", async () => {
    const scope = scopeFor(fixture.tenantA);
    const eventId = randomUUID();
    await expect(
      unitOfWork.run(scope, async (tx) => {
        await tx.query(
          `INSERT INTO outbox_events (id, event_type, payload, status)
           VALUES ($1, 'crm.record.sync', '{}'::jsonb, 'pending')`,
          [eventId],
        );
        throw new Error("API_VALIDATION_ABORT");
      }),
    ).rejects.toThrow("API_VALIDATION_ABORT");

    const rows = await pool.query(`SELECT id FROM outbox_events WHERE id = $1`, [eventId]);
    expect(rows.rows).toHaveLength(0);
  });

  it("rejects stale authority in Worker when membership version changes after outbox enqueue", async () => {
    const scope = scopeFor(fixture.tenantB);
    const nonce = `nonce-stale-${randomUUID()}`;
    const eventId = randomUUID();
    const envelope = createWorkerEnvelope(
      {
        applicationId: fixture.applicationId,
        installationId: fixture.installationId,
        tenantId: fixture.tenantB,
        principalId: fixture.principalId,
        jobType: "crm.record.sync",
        schemaRevision: "1",
        nonce,
        issuedAt: Date.now(),
        keyId: "k1",
        payload: { membershipVersion: 1, recordId: "rec-stale" },
      },
      SECRET_V1,
    );

    await unitOfWork.run(scope, async (tx) => {
      await tx.query(
        `INSERT INTO outbox_events (id, event_type, payload, status)
         VALUES ($1, 'crm.record.sync', $2::jsonb, 'pending')`,
        [eventId, JSON.stringify({ envelope })],
      );
    });

    // Membership version bumped concurrently before Worker processes the job.
    await pool.query(
      `UPDATE m02_probe8_authority
          SET membership_version = 2
        WHERE application_id = $1 AND tenant_id = $2 AND principal_id = $3`,
      [fixture.applicationId, fixture.tenantB, fixture.principalId],
    );

    await relayNextOutboxToBullMq(eventId);
    const jobId = platformActionJobId({
      installationId: fixture.installationId,
      applicationId: fixture.applicationId,
      tenantId: fixture.tenantB,
      nonce,
    });
    const job = await queue.getJob(jobId);
    await expect(job!.waitUntilFinished(events, 15_000)).rejects.toThrow(/STALE_AUTHORITY/);

    const effects = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM m02_probe8_effects WHERE nonce = $1`,
      [nonce],
    );
    expect(effects.rows[0]?.count).toBe(0);
  });

  it("enforces legal-hold and retention window when pruning expired worker receipts", async () => {
    const scope = scopeFor(fixture.tenantA);
    await expect(
      pruneExpiredWorkerReceipts({
        scope,
        installationId: fixture.installationId,
        unitOfWork,
        retentionDays: 30,
        legalHold: true,
        assertRetentionAuthorized: async () => undefined,
        verifyQueueDrained: async () => true,
        resolveAuthoritativeLegalHold: async () => false,
      }),
    ).rejects.toThrow(AtomicWorkerEffectError);

    // Backdate receipts for tenantA to 45 days ago and prune with 30-day retention.
    await pool.query(
      `UPDATE platform_worker_effect_receipts
          SET recorded_at = NOW() - INTERVAL '45 days'
        WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3`,
      [fixture.installationId, fixture.applicationId, fixture.tenantA],
    );

    // Cross-tenant negative control: even with GRANT DELETE on the retention role,
    // 0078's FOR DELETE RLS policy MUST deny deleting tenantB's receipt when scoped to tenantA.
    const tenantBNonce = `nonce-tenantb-keep-${randomUUID()}`;
    await pool.query(
      `INSERT INTO platform_worker_effect_receipts
         (installation_id, application_id, tenant_id, nonce, principal_id, job_type, schema_revision, payload_digest, recorded_at)
       VALUES ($1, $2, $3, $4, $5, 'crm.record.sync', '1', $6, NOW() - INTERVAL '45 days')`,
      [fixture.installationId, fixture.applicationId, fixture.tenantB, tenantBNonce, fixture.principalId, "a".repeat(64)],
    );
    const crossTenantDeleted = await unitOfWork.run(scope, async (tx) => {
      const res = await tx.query<{ nonce: string }>(
        `DELETE FROM platform_worker_effect_receipts
          WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3 AND nonce = $4
          RETURNING nonce`,
        [fixture.installationId, fixture.applicationId, fixture.tenantB, tenantBNonce],
      );
      return res.rows.length;
    });
    expect(crossTenantDeleted).toBe(0);
    const tenantBStillPresent = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM platform_worker_effect_receipts WHERE installation_id = $1 AND tenant_id = $2 AND nonce = $3`,
      [fixture.installationId, fixture.tenantB, tenantBNonce],
    );
    expect(tenantBStillPresent.rows[0]?.count).toBe(1);

    // Migration 0078 enforces scoped FOR DELETE RLS (installation_id + application_id + tenant_id)
    // without granting DELETE to PUBLIC or normal runtime roles.
    const pruned = await pruneExpiredWorkerReceipts({
      scope,
      installationId: fixture.installationId,
      unitOfWork,
      retentionDays: 30,
      legalHold: false,
      assertRetentionAuthorized: async () => undefined,
      verifyQueueDrained: async () => true,
      resolveAuthoritativeLegalHold: async () => false,
    });
    expect(pruned.deletedCount).toBeGreaterThanOrEqual(1);
    const tenantBAfterPrune = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM platform_worker_effect_receipts WHERE installation_id = $1 AND tenant_id = $2 AND nonce = $3`,
      [fixture.installationId, fixture.tenantB, tenantBNonce],
    );
    expect(tenantBAfterPrune.rows[0]?.count).toBe(1);
  });
});
