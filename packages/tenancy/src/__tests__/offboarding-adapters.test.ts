import { describe, expect, it, vi } from "vitest";
import {
  createTenantOffboardingAdapters,
  validateTenantS3Prefix,
  type OffboardingQueueJobLike,
  type OffboardingQueueLike,
  type OffboardingS3ClientLike,
} from "../offboarding-adapters";
import { LifecycleContractError } from "../lifecycle";
import type { OffboardingDbPool } from "../offboarding-orchestrator";

interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function makeFakePool(options?: {
  persistedLegalHold?: boolean;
  rowCounts?: Record<string, number>;
}): { pool: OffboardingDbPool; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const counts = options?.rowCounts ?? {
    platform_crm_records: 4,
    platform_workflow_runs: 2,
  };

  const query = async <TRow = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<{ readonly rows: readonly TRow[] }> => {
    queries.push({ sql, params });
    if (sql.includes("FROM platform_tenant_offboarding_jobs")) {
      return {
        rows: (options?.persistedLegalHold
          ? [{ legal_hold: true }]
          : []) as unknown as TRow[],
      };
    }
    const countMatch = /SELECT COUNT\(\*\)::int AS count FROM "([^"]+)"/.exec(sql);
    if (countMatch) {
      const table = countMatch[1]!;
      return {
        rows: [{ count: counts[table] ?? 0 }] as unknown as TRow[],
      };
    }
    return { rows: [] };
  };

  const pool: OffboardingDbPool = {
    query,
    connect: async () => ({
      query,
      release: () => undefined,
    }),
  };
  return { pool, queries };
}

describe("createTenantOffboardingAdapters (M02-E11)", () => {
  it("always enforces backupErasureClaim === NOT_CLAIMED and canonical tenant S3 prefix", () => {
    const { pool } = makeFakePool();
    const adapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
    });
    expect(adapters.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(adapters.s3Prefix).toBe("tenants/tenant-alpha/");
  });

  it("exports tenant-scoped SQL counts inside a READ ONLY transaction with RLS context", async () => {
    const { pool, queries } = makeFakePool({
      rowCounts: {
        platform_crm_records: 7,
        platform_workflow_runs: 3,
      },
    });
    const adapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      tables: [
        { table: "platform_crm_records", tenantColumn: "tenant_id", applicationColumn: "application_id" },
        { table: "platform_workflow_runs", tenantColumn: "tenant_id", applicationColumn: "application_id" },
      ],
    });

    const counts = await adapters.exportSqlRows();
    expect(counts).toEqual({
      platform_crm_records: 7,
      platform_workflow_runs: 3,
    });
    expect(queries[0]?.sql).toBe("BEGIN READ ONLY");
    expect(queries[1]?.sql).toContain("set_config('vibress.application_id'");
    expect(queries[1]?.params).toEqual(["crm-app", "tenant-alpha", "inst-1"]);
    const selectQueries = queries.filter((q) => q.sql.startsWith("SELECT COUNT"));
    expect(selectQueries).toHaveLength(2);
    for (const q of selectQueries) {
      expect(q.params).toEqual(["tenant-alpha", "crm-app"]);
    }
  });

  it("rejects SQL injection attempts, unallowlisted tables, and protected lifecycle tables", () => {
    const { pool } = makeFakePool();

    expect(() =>
      createTenantOffboardingAdapters({
        pool,
        installationId: "inst-1",
        applicationId: "crm-app",
        tenantId: "tenant-alpha",
        tables: [{ table: "platform_crm_records; DROP TABLE users--", tenantColumn: "tenant_id" }],
      }),
    ).toThrow(LifecycleContractError);

    expect(() =>
      createTenantOffboardingAdapters({
        pool,
        installationId: "inst-1",
        applicationId: "crm-app",
        tenantId: "tenant-alpha",
        tables: [{ table: "not_in_allowlist", tenantColumn: "tenant_id" }],
      }),
    ).toThrow(LifecycleContractError);

    expect(() =>
      createTenantOffboardingAdapters({
        pool,
        installationId: "inst-1",
        applicationId: "crm-app",
        tenantId: "tenant-alpha",
        allowedTables: ["platform_tenant_tombstones"],
        tables: [{ table: "platform_tenant_tombstones", tenantColumn: "tenant_id" }],
      }),
    ).toThrow(/protected/);
  });

  it("fails closed on deleteSqlTenantData unless confirmDestructiveExecution === true and no legal hold", async () => {
    const { pool, queries } = makeFakePool();
    const inertAdapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
    });
    await expect(inertAdapters.deleteSqlTenantData()).rejects.toThrow(/confirmDestructiveExecution/);
    expect(queries).toHaveLength(0);

    const callerHoldAdapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      legalHold: true,
    });
    await expect(callerHoldAdapters.deleteSqlTenantData()).rejects.toThrow(/legal hold/);
    expect(queries).toHaveLength(0);

    const { pool: persistedHoldPool, queries: persistedQueries } = makeFakePool({
      persistedLegalHold: true,
    });
    const persistedHoldAdapters = createTenantOffboardingAdapters({
      pool: persistedHoldPool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      legalHold: false,
    });
    await expect(persistedHoldAdapters.deleteSqlTenantData()).rejects.toThrow(
      /persisted legal hold/,
    );
    expect(persistedQueries.some((q) => q.sql.startsWith("DELETE FROM"))).toBe(false);
    expect(persistedQueries.some((q) => q.sql === "ROLLBACK")).toBe(true);
  });

  it("executes parameterized tenant-scoped SQL deletion when confirmed and no legal hold exists", async () => {
    const { pool, queries } = makeFakePool({ persistedLegalHold: false });
    const adapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      legalHold: false,
      tables: [
        { table: "platform_crm_records", tenantColumn: "tenant_id", applicationColumn: "application_id" },
      ],
    });

    await adapters.deleteSqlTenantData();
    const deletes = queries.filter((q) => q.sql.startsWith("DELETE FROM"));
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toEqual({
      sql: `DELETE FROM "platform_crm_records" WHERE "tenant_id" = $1 AND "application_id" = $2`,
      params: ["tenant-alpha", "crm-app"],
    });
    expect(queries.some((q) => q.sql === "COMMIT")).toBe(true);
  });

  it("purges only matching tenant/application queue jobs and handles empty queues safely", async () => {
    const { pool } = makeFakePool();

    const emptyAdapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      queues: [],
    });
    expect(await emptyAdapters.purgeQueueJobs()).toBe(0);

    const makeJob = (id: string, data: unknown): OffboardingQueueJobLike & { removed: boolean } => {
      const job = {
        id,
        data,
        removed: false,
        remove: vi.fn(async () => {
          job.removed = true;
        }),
      };
      return job;
    };

    const matchingDirect = makeJob("j1", { tenantId: "tenant-alpha", applicationId: "crm-app" });
    const matchingEnvelope = makeJob("j2", {
      envelope: { tenantId: "tenant-alpha", applicationId: "crm-app" },
    });
    const otherTenant = makeJob("j3", { tenantId: "tenant-beta", applicationId: "crm-app" });
    const otherApp = makeJob("j4", { tenantId: "tenant-alpha", applicationId: "other-app" });

    const queue: OffboardingQueueLike = {
      name: "vibress-platform-actions",
      getJobs: vi.fn(async (_types, start = 0) =>
        start === 0 ? [matchingDirect, matchingEnvelope, otherTenant, otherApp] : [],
      ),
    };

    const adapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      queues: [queue],
    });

    const purged = await adapters.purgeQueueJobs();
    expect(purged).toBe(2);
    expect(matchingDirect.removed).toBe(true);
    expect(matchingEnvelope.removed).toBe(true);
    expect(otherTenant.removed).toBe(false);
    expect(otherApp.removed).toBe(false);
  });

  it("validates S3 prefixes strictly and rejects empty, root, cross-tenant, and traversal prefixes", () => {
    expect(validateTenantS3Prefix("tenant-alpha")).toBe("tenants/tenant-alpha/");
    expect(validateTenantS3Prefix("tenant-alpha", "tenants/tenant-alpha/uploads")).toBe(
      "tenants/tenant-alpha/uploads/",
    );

    const maliciousPrefixes = [
      "",
      "/",
      "tenants/",
      "tenants/tenant-beta/",
      "tenants/tenant-alpha-other/",
      "tenants/tenant-alpha/../tenant-beta/",
      "tenants/tenant-alpha/%2e%2e/tenant-beta/",
      "tenants/tenant-alpha\\..\\tenant-beta/",
      "/tenants/tenant-alpha/",
    ];
    for (const bad of maliciousPrefixes) {
      expect(() => validateTenantS3Prefix("tenant-alpha", bad)).toThrow(LifecycleContractError);
    }
  });

  it("deletes S3 keys strictly under tenants/<tenantId>/ and refuses out-of-scope keys from backend", async () => {
    const { pool } = makeFakePool();
    const deletedBatches: string[][] = [];
    const s3Client: OffboardingS3ClientLike = {
      listKeys: vi
        .fn()
        .mockResolvedValueOnce({
          keys: ["tenants/tenant-alpha/a.png", "tenants/tenant-alpha/b.png"],
          nextContinuationToken: "page-2",
        })
        .mockResolvedValueOnce({
          keys: ["tenants/tenant-alpha/c.png"],
        }),
      deleteKeys: vi.fn(async (keys) => {
        deletedBatches.push([...keys]);
        return keys.length;
      }),
    };

    const adapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      s3Client,
    });

    const deleted = await adapters.deleteS3Prefix();
    expect(deleted).toBe(3);
    expect(deletedBatches).toEqual([
      ["tenants/tenant-alpha/a.png", "tenants/tenant-alpha/b.png"],
      ["tenants/tenant-alpha/c.png"],
    ]);

    const rogueS3: OffboardingS3ClientLike = {
      listKeys: vi.fn(async () => ({
        keys: ["tenants/tenant-beta/secret.pdf"],
      })),
      deleteKeys: vi.fn(async () => 1),
    };
    const rogueAdapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      s3Client: rogueS3,
    });
    await expect(rogueAdapters.deleteS3Prefix()).rejects.toThrow(/outside tenant prefix/);
    expect(rogueS3.deleteKeys).not.toHaveBeenCalled();
  });

  it("fails closed on purgeQueueJobs and deleteS3Prefix when persisted DB legal_hold = true", async () => {
    const { pool, queries } = makeFakePool({ persistedLegalHold: true });
    const jobRemove = vi.fn(async () => undefined);
    const queue: OffboardingQueueLike = {
      name: "vibress-platform-actions",
      getJobs: vi.fn(async () => [
        {
          id: "j-hold",
          data: { tenantId: "tenant-alpha", applicationId: "crm-app" },
          remove: jobRemove,
        },
      ]),
    };
    const s3Client: OffboardingS3ClientLike = {
      listKeys: vi.fn(async () => ({
        keys: ["tenants/tenant-alpha/file.png"],
      })),
      deleteKeys: vi.fn(async () => 1),
    };

    const adapters = createTenantOffboardingAdapters({
      pool,
      installationId: "inst-1",
      applicationId: "crm-app",
      tenantId: "tenant-alpha",
      confirmDestructiveExecution: true,
      legalHold: false,
      queues: [queue],
      s3Client,
    });

    await expect(adapters.purgeQueueJobs()).rejects.toThrow(
      /destructive QUEUE offboarding refused: persisted legal hold is active/,
    );
    expect(queue.getJobs).not.toHaveBeenCalled();
    expect(jobRemove).not.toHaveBeenCalled();

    await expect(adapters.deleteS3Prefix()).rejects.toThrow(
      /destructive OBJECT_STORAGE offboarding refused: persisted legal hold is active/,
    );
    expect(s3Client.listKeys).not.toHaveBeenCalled();
    expect(s3Client.deleteKeys).not.toHaveBeenCalled();

    const holdQueries = queries.filter((q) => q.sql.includes("FROM platform_tenant_offboarding_jobs"));
    expect(holdQueries).toHaveLength(2);
    expect(queries.filter((q) => q.sql === "BEGIN READ ONLY")).toHaveLength(2);
    expect(queries.filter((q) => q.sql === "ROLLBACK")).toHaveLength(2);
  });
});
