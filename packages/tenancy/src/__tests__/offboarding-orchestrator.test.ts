import { describe, expect, it, vi } from "vitest";
import {
  asApplicationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import {
  assertPersistedNotTombstoned,
  executePersistedTenantOffboarding,
  type OffboardingDbPool,
} from "../offboarding-orchestrator";
import { LifecycleContractError } from "../lifecycle";
import { verifyTenantScope, type MembershipRecord } from "../scope";

const applicationId = asApplicationId("customer-crm");
const tenantId = asTenantId("tenant-a");
const principalId = asPrincipalId("principal-1");
const INSTALLATION = "inst-test-1";

function scopeWith(permissions: readonly string[]) {
  const principal: VerifiedPrincipal = {
    id: principalId,
    kind: "staff",
    applicationId,
    tenantIds: [tenantId],
    roles: ["ops"],
    permissions: [...permissions],
  };
  const membership: MembershipRecord = {
    applicationId,
    tenantId,
    principalId,
    active: true,
    roles: ["ops"],
    permissions: [...permissions],
  };
  return verifyTenantScope({
    applicationId,
    tenantId,
    principal,
    membership,
    authorization: { allowed: true, permissions: [...permissions], policyVersion: "test-v1" },
  });
}

interface StoredJob {
  status: string;
  legal_hold: boolean;
  journal_entries_json: unknown;
  legal_hold_release_json: unknown;
}

class FakePool implements OffboardingDbPool {
  readonly installations = new Set<string>([INSTALLATION]);
  readonly jobs = new Map<string, StoredJob>();
  readonly tombstones = new Map<string, { digest: string }>();
  readonly queries: string[] = [];

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<{ rows: TRow[] }> {
    this.queries.push(sql);
    const tombstoneKey = `${params[0]}|${params[1]}|${params[2]}`;
    if (sql.includes("FROM platform_installations")) {
      return { rows: (this.installations.has(String(params[0])) ? [{ id: String(params[0]) }] : []) as unknown as TRow[] };
    }
    if (sql.includes("SELECT digest FROM platform_tenant_tombstones")) {
      const found = this.tombstones.get(tombstoneKey);
      return { rows: (found ? [found] : []) as unknown as TRow[] };
    }
    if (sql.includes("FROM platform_tenant_offboarding_jobs")) {
      const row = this.jobs.get(String(params[0]));
      return { rows: (row ? [{ ...row }] : []) as unknown as TRow[] };
    }
    if (sql.includes("INSERT INTO platform_tenant_offboarding_jobs")) {
      const existing = this.jobs.get(String(params[0]));
      const release = params[10] === null || params[10] === undefined
        ? (existing?.legal_hold_release_json ?? null)
        : JSON.parse(String(params[10]));
      this.jobs.set(String(params[0]), {
        status: String(params[5]),
        legal_hold: params[6] === true,
        journal_entries_json: JSON.parse(String(params[9])),
        legal_hold_release_json: release,
      });
      return { rows: [] };
    }
    if (sql.includes("UPDATE platform_tenant_offboarding_jobs")) {
      const row = this.jobs.get(String(params[0]));
      if (row) {
        row.status = String(params[1]);
        row.journal_entries_json = JSON.parse(String(params[2]));
      }
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO platform_tenant_tombstones")) {
      if (!this.tombstones.has(tombstoneKey)) {
        this.tombstones.set(tombstoneKey, { digest: String(params[4]) });
      }
      return { rows: [] };
    }
    return { rows: [] };
  }

  async connect(): Promise<{
    query<TRow = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ rows: TRow[] }>;
    release(): void;
  }> {
    return {
      query: <TRow = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) => this.query<TRow>(sql, params),
      release: () => undefined,
    };
  }

  jobRow(): StoredJob {
    const [row] = [...this.jobs.values()];
    if (!row) throw new Error("expected a stored job");
    return row;
  }
}

function baseOptions(pool: FakePool, overrides: Record<string, unknown> = {}) {
  return {
    pool,
    installationId: INSTALLATION,
    scope: scopeWith(["tenant.offboard"]),
    legalHold: false,
    reason: "customer offboarding",
    surfaces: ["POSTGRES", "QUEUE"] as const,
    exportSqlRows: async () => ({ rows: 3 }),
    deleteSqlTenantData: vi.fn(async () => undefined),
    purgeQueueJobs: vi.fn(async () => 2),
    ...overrides,
  };
}

describe("persisted offboarding orchestrator (M02-E11 inert hardening)", () => {
  it("is inert by default: no callbacks, no tombstone, DRY_RUN journal persisted", async () => {
    const pool = new FakePool();
    const options = baseOptions(pool);
    const result = await executePersistedTenantOffboarding(options);
    expect(result.status).toBe("DRY_RUN");
    expect(result.tombstoneDigest).toBeNull();
    expect(result.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(options.deleteSqlTenantData).not.toHaveBeenCalled();
    expect(options.purgeQueueJobs).not.toHaveBeenCalled();
    expect(pool.tombstones.size).toBe(0);
    const row = pool.jobRow();
    expect(row.status).toBe("DRY_RUN");
    const journal = row.journal_entries_json as Array<{ surface: string; status: string }>;
    expect(journal.map((e) => e.status)).toEqual(["PENDING", "PENDING"]);
  });

  it("fails closed when executing without a destructive authorization record", async () => {
    const pool = new FakePool();
    const options = baseOptions(pool, { executeDestructive: true });
    await expect(executePersistedTenantOffboarding(options)).rejects.toThrow(LifecycleContractError);
    expect(options.deleteSqlTenantData).not.toHaveBeenCalled();
    expect(pool.tombstones.size).toBe(0);
  });

  it("fails closed when executing without the tenant.offboard permission", async () => {
    const pool = new FakePool();
    const options = baseOptions(pool, {
      scope: scopeWith(["customers.read"]),
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
    });
    await expect(executePersistedTenantOffboarding(options)).rejects.toThrow(/tenant\.offboard/);
    expect(options.deleteSqlTenantData).not.toHaveBeenCalled();
    expect(pool.tombstones.size).toBe(0);
  });

  it("persisted legal hold overrides a caller-supplied false until an explicit release record", async () => {
    const pool = new FakePool();
    const heldOptions = baseOptions(pool, { legalHold: true });
    const held = await executePersistedTenantOffboarding(heldOptions);
    expect(held.status).toBe("BLOCKED_LEGAL_HOLD");

    const sneakyOptions = baseOptions(pool, {
      legalHold: false,
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
    });
    const sneaky = await executePersistedTenantOffboarding(sneakyOptions);
    expect(sneaky.status).toBe("BLOCKED_LEGAL_HOLD");
    expect(sneakyOptions.deleteSqlTenantData).not.toHaveBeenCalled();
    expect(pool.tombstones.size).toBe(0);
    expect(pool.jobRow().legal_hold).toBe(true);

    const releasedOptions = baseOptions(pool, {
      legalHold: false,
      legalHoldRelease: { releasedBy: "counsel-1", reason: "hold lifted per matter-9" },
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
    });
    const released = await executePersistedTenantOffboarding(releasedOptions);
    expect(released.status).toBe("COMPLETED");
    expect(released.tombstoneDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(releasedOptions.deleteSqlTenantData).toHaveBeenCalledTimes(1);
    expect(released.purgedQueueJobs).toBe(2);
    const row = pool.jobRow();
    expect(row.status).toBe("COMPLETED");
    expect(row.legal_hold).toBe(false);
    expect((row.legal_hold_release_json as { releasedBy: string }).releasedBy).toBe("counsel-1");
    const journal = row.journal_entries_json as Array<{ surface: string; status: string }>;
    expect(journal.every((e) => e.status === "DELETED")).toBe(true);
  });

  it("returns BACKUP_RETENTION_PENDING (never COMPLETED) when BACKUPS is in scope", async () => {
    const pool = new FakePool();
    const options = baseOptions(pool, {
      surfaces: ["POSTGRES", "QUEUE", "BACKUPS"],
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
    });
    const result = await executePersistedTenantOffboarding(options);
    expect(result.status).toBe("BACKUP_RETENTION_PENDING");
    expect(result.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(result.tombstoneDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(pool.jobRow().status).toBe("BACKUP_RETENTION_PENDING");
  });

  it("journals FAILED on callback error and skips DELETED surfaces on retry", async () => {
    const pool = new FakePool();
    let sqlAttempts = 0;
    const flakyOptions = baseOptions(pool, {
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
      deleteSqlTenantData: vi.fn(async () => {
        sqlAttempts += 1;
        if (sqlAttempts === 1) throw new Error("sql boom");
      }),
    });
    await expect(executePersistedTenantOffboarding(flakyOptions)).rejects.toThrow("sql boom");
    const afterFailure = pool.jobRow().journal_entries_json as Array<{ surface: string; status: string; lastError?: string }>;
    expect(afterFailure.find((e) => e.surface === "QUEUE")?.status).toBe("DELETED");
    expect(afterFailure.find((e) => e.surface === "POSTGRES")).toMatchObject({ status: "FAILED", lastError: "sql boom" });
    const purgeCallsAfterFailure = (flakyOptions.purgeQueueJobs as ReturnType<typeof vi.fn>).mock.calls.length;

    const retryOptions = baseOptions(pool, {
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
      deleteSqlTenantData: flakyOptions.deleteSqlTenantData,
      purgeQueueJobs: flakyOptions.purgeQueueJobs,
    });
    const retried = await executePersistedTenantOffboarding(retryOptions);
    expect(retried.status).toBe("COMPLETED");
    expect(sqlAttempts).toBe(2);
    expect((flakyOptions.purgeQueueJobs as ReturnType<typeof vi.fn>).mock.calls.length).toBe(purgeCallsAfterFailure);
  });

  it("fails closed when executing against a tombstoned tenant", async () => {
    const pool = new FakePool();
    const first = baseOptions(pool, {
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
    });
    await executePersistedTenantOffboarding(first);
    const again = baseOptions(pool, {
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "ops-lead", reason: "ticket-1" },
    });
    await expect(executePersistedTenantOffboarding(again)).rejects.toThrow(/already tombstoned/);
    expect(again.deleteSqlTenantData).not.toHaveBeenCalled();
  });

  it("sets transaction-scoped RLS context on offboarding and tombstone queries", async () => {
    const pool = new FakePool();
    await executePersistedTenantOffboarding(baseOptions(pool));
    await assertPersistedNotTombstoned(pool, INSTALLATION, applicationId, tenantId);
    const setConfigCalls = pool.queries.filter((q) => q.includes("set_config('vibress.application_id'"));
    expect(setConfigCalls.length).toBeGreaterThanOrEqual(3);
  });

  it("rejects unauthorized dry-run and legal-hold release without tenant.offboard", async () => {
    const pool = new FakePool();
    await executePersistedTenantOffboarding(baseOptions(pool, { legalHold: true }));
    const unauthDryRun = baseOptions(pool, {
      scope: scopeWith(["customers.read"]),
      legalHold: false,
      legalHoldRelease: { releasedBy: "unauthorized-user", reason: "attempt bypass" },
    });
    await expect(executePersistedTenantOffboarding(unauthDryRun)).rejects.toThrow(/tenant\.offboard/);
    expect(pool.jobRow().legal_hold).toBe(true);
  });

  it("fails closed when legalHold=true and legalHoldRelease are supplied together", async () => {
    const pool = new FakePool();
    const contradictory = baseOptions(pool, {
      legalHold: true,
      legalHoldRelease: { releasedBy: "counsel-1", reason: "contradictory" },
    });
    await expect(executePersistedTenantOffboarding(contradictory)).rejects.toThrow(/simultaneously/);
    expect(pool.jobs.size).toBe(0);
  });
});
