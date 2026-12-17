import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  asApplicationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import { Queue, QUEUE_NAMES, getBullMqRedisConnection, getQueueIsolationOptions } from "@vibress/queue";
import {
  LifecycleContractError,
  assertPersistedNotTombstoned,
  executePersistedTenantOffboarding,
  verifyTenantScope,
  type VerifiedScope,
} from "@vibress/tenancy";

const fixture = {
  applicationId: `app-m02c-${randomUUID()}`,
  installationId: `install-m02c-${randomUUID()}`,
  tenantId: `tenant-m02c-${randomUUID()}`,
  principalId: `principal-m02c-${randomUUID()}`,
};

let pool: Pool;
let queue: Queue;

function scopeFor(): VerifiedScope {
  const applicationId = asApplicationId(fixture.applicationId);
  const tenantId = asTenantId(fixture.tenantId);
  const principalId = asPrincipalId(fixture.principalId);
  const permissions = ["tenant.offboard"];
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
    authorization: { allowed: true, permissions, policyVersion: "m02c-v1" },
  });
}

describe("M02 Track C: persisted PostgreSQL + BullMQ tenant offboarding & tombstone", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS m02c_tenant_rows (
        id serial PRIMARY KEY,
        tenant_id text NOT NULL,
        data text NOT NULL
      );
    `);
    await pool.query(`INSERT INTO m02c_tenant_rows (tenant_id, data) VALUES ($1, 'row1'), ($1, 'row2')`, [
      fixture.tenantId,
    ]);
    queue = new Queue(QUEUE_NAMES.PLATFORM_ACTIONS, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });
    await queue.add("tenant.job", { tenantId: fixture.tenantId });
  }, 20000);

  afterAll(async () => {
    if (queue) await queue.close();
    if (pool) {
      await pool.query(`DELETE FROM platform_tenant_offboarding_jobs WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DELETE FROM platform_tenant_tombstones WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DROP TABLE IF EXISTS m02c_tenant_rows`);
      await pool.end();
    }
  });

  it("blocks deletion under legal hold, then exports, cleans SQL/BullMQ, and persists resurrection-blocking tombstone", async () => {
    const scope = scopeFor();
    const held = await executePersistedTenantOffboarding({
      pool,
      installationId: fixture.installationId,
      scope,
      legalHold: true,
      reason: "compliance hold",
      surfaces: ["POSTGRES", "QUEUE"],
      exportSqlRows: async () => {
        const res = await pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM m02c_tenant_rows WHERE tenant_id = $1`,
          [fixture.tenantId],
        );
        return { m02c_tenant_rows: res.rows[0]?.count ?? 0 };
      },
      deleteSqlTenantData: async () => {
        await pool.query(`DELETE FROM m02c_tenant_rows WHERE tenant_id = $1`, [fixture.tenantId]);
      },
      purgeQueueJobs: async () => 0,
    });
    expect(held.status).toBe("BLOCKED_LEGAL_HOLD");
    expect(held.backupErasureClaim).toBe("NOT_CLAIMED");

    const completed = await executePersistedTenantOffboarding({
      pool,
      installationId: fixture.installationId,
      scope,
      legalHold: false,
      legalHoldRelease: { releasedBy: "counsel-test", reason: "hold lifted for test" },
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "m02-test-harness", reason: "integration test execution" },
      reason: "customer offboarding",
      surfaces: ["POSTGRES", "QUEUE"],
      exportSqlRows: async () => {
        const res = await pool.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM m02c_tenant_rows WHERE tenant_id = $1`,
          [fixture.tenantId],
        );
        return { m02c_tenant_rows: res.rows[0]?.count ?? 0 };
      },
      deleteSqlTenantData: async () => {
        await pool.query(`DELETE FROM m02c_tenant_rows WHERE tenant_id = $1`, [fixture.tenantId]);
      },
      purgeQueueJobs: async () => {
        const waiting = await queue.getWaiting();
        let purged = 0;
        for (const j of waiting) {
          if ((j.data as { tenantId?: string })?.tenantId === fixture.tenantId) {
            await j.remove();
            purged += 1;
          }
        }
        return purged;
      },
    });
    expect(completed.status).toBe("COMPLETED");
    expect(completed.purgedQueueJobs).toBe(1);
    expect(completed.tombstoneDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(completed.backupErasureClaim).toBe("NOT_CLAIMED");

    const remaining = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM m02c_tenant_rows WHERE tenant_id = $1`,
      [fixture.tenantId],
    );
    expect(remaining.rows[0]?.count).toBe(0);

    await expect(
      assertPersistedNotTombstoned(pool, fixture.installationId, fixture.applicationId, fixture.tenantId),
    ).rejects.toThrow(LifecycleContractError);
  });

  it("enforces FORCE RLS under a non-owner NOSUPERUSER NOBYPASSRLS role", async () => {
    const rlsRole = `m02_rls_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const rlsTenant = `tenant-m02rls-${randomUUID()}`;
    const rlsInstall = `install-m02rls-${randomUUID()}`;
    const rlsApp = asApplicationId(fixture.applicationId);
    const rlsTid = asTenantId(rlsTenant);
    const rlsPid = asPrincipalId(fixture.principalId);
    const rlsScope = verifyTenantScope({
      applicationId: rlsApp,
      tenantId: rlsTid,
      principal: {
        id: rlsPid,
        kind: "staff",
        applicationId: rlsApp,
        tenantIds: [rlsTid],
        roles: ["owner"],
        permissions: ["tenant.offboard"],
      },
      membership: {
        applicationId: rlsApp,
        tenantId: rlsTid,
        principalId: rlsPid,
        active: true,
        roles: ["owner"],
        permissions: ["tenant.offboard"],
      },
      authorization: { allowed: true, permissions: ["tenant.offboard"], policyVersion: "m02c-rls-v1" },
    });

    await pool.query(`CREATE ROLE ${rlsRole} LOGIN PASSWORD 'rls_test_pw' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await pool.query(
      `GRANT SELECT, INSERT, UPDATE ON platform_tenant_offboarding_jobs, platform_tenant_tombstones TO ${rlsRole}`,
    );

    const parsed = new URL(process.env.DATABASE_URL!);
    parsed.username = rlsRole;
    parsed.password = "rls_test_pw";
    const nonOwnerPool = new Pool({ connectionString: parsed.toString() });

    try {
      const held = await executePersistedTenantOffboarding({
        pool: nonOwnerPool,
        installationId: rlsInstall,
        scope: rlsScope,
        legalHold: true,
        reason: "non-owner rls hold",
        surfaces: ["POSTGRES", "QUEUE"],
        exportSqlRows: async () => ({ rows: 0 }),
        deleteSqlTenantData: async () => undefined,
        purgeQueueJobs: async () => 0,
      });
      expect(held.status).toBe("BLOCKED_LEGAL_HOLD");

      const completed = await executePersistedTenantOffboarding({
        pool: nonOwnerPool,
        installationId: rlsInstall,
        scope: rlsScope,
        legalHold: false,
        legalHoldRelease: { releasedBy: "counsel-rls", reason: "rls test release" },
        executeDestructive: true,
        destructiveAuthorization: { approvedBy: "rls-test", reason: "rls verification" },
        reason: "non-owner rls offboard",
        surfaces: ["POSTGRES", "QUEUE"],
        exportSqlRows: async () => ({ rows: 0 }),
        deleteSqlTenantData: async () => undefined,
        purgeQueueJobs: async () => 0,
      });
      expect(completed.status).toBe("COMPLETED");
      expect(completed.backupErasureClaim).toBe("NOT_CLAIMED");

      await expect(
        assertPersistedNotTombstoned(nonOwnerPool, rlsInstall, fixture.applicationId, rlsTenant),
      ).rejects.toThrow(LifecycleContractError);

      // Unscoped read as non-owner MUST see 0 rows due to FORCE RLS
      const unscopedJobs = await nonOwnerPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM platform_tenant_offboarding_jobs WHERE installation_id = $1`,
        [rlsInstall],
      );
      expect(unscopedJobs.rows[0]?.cnt).toBe(0);
    } finally {
      await nonOwnerPool.end();
      await pool.query(`DELETE FROM platform_tenant_offboarding_jobs WHERE installation_id = $1`, [rlsInstall]);
      await pool.query(`DELETE FROM platform_tenant_tombstones WHERE installation_id = $1`, [rlsInstall]);
      await pool.query(
        `REVOKE ALL ON platform_tenant_offboarding_jobs, platform_tenant_tombstones FROM ${rlsRole}`,
      );
      await pool.query(`DROP ROLE IF EXISTS ${rlsRole}`);
    }
  });
});
