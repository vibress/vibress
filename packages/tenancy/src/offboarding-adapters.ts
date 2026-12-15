import { LEGACY_PUBLICATION_FALLBACK } from "@vibress/platform-kernel";
import { LifecycleContractError } from "./lifecycle";
import type { OffboardingDbClient, OffboardingDbPool } from "./offboarding-orchestrator";

const SAFE_SQL_IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
const SAFE_TENANT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Tables that must NEVER be deleted by tenant data erasure adapters.
 * Lifecycle ledgers, tombstones, installation metadata, and immutable audit
 * records remain protected even if a caller attempts to include them.
 */
export const PROTECTED_OFFBOARDING_TABLES: ReadonlySet<string> = new Set([
  "platform_tenant_offboarding_jobs",
  "platform_tenant_tombstones",
  "platform_installations",
  "platform_applications",
  "platform_installation_tenant_bindings",
  "platform_memberships",
  "audit_events",
  "users",
]);

export interface OffboardingSqlTableSpec {
  readonly table: string;
  readonly tenantColumn: string;
  readonly applicationColumn?: string;
}

/**
 * Default allowlist of tenant-scoped platform tables eligible for export and
 * destructive offboarding erasure.
 */
export const DEFAULT_OFFBOARDING_SQL_TABLES: readonly OffboardingSqlTableSpec[] = Object.freeze([
  Object.freeze({ table: "platform_crm_records", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_workflow_runs", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_inbox_events", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_api_idempotency_receipts", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_event_dead_letters", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_tenant_entitlements", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_agent_audit_logs", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_visual_app_irs", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
  Object.freeze({ table: "platform_cloud_usage_events", tenantColumn: "tenant_id", applicationColumn: "application_id" }),
]);

export interface OffboardingQueueJobLike {
  readonly id?: string;
  readonly data?: unknown;
  remove(): Promise<void>;
}

/** Structural interface compatible with BullMQ Queue instances. */
export interface OffboardingQueueLike {
  readonly name?: string;
  getJobs(
    types?: readonly string[],
    start?: number,
    end?: number,
  ): Promise<readonly OffboardingQueueJobLike[]>;
}

/** Structural interface for S3-compatible prefix listing and batch deletion. */
export interface OffboardingS3ClientLike {
  listKeys(
    prefix: string,
    continuationToken?: string,
  ): Promise<{
    readonly keys: readonly string[];
    readonly nextContinuationToken?: string;
  }>;
  deleteKeys(keys: readonly string[]): Promise<number>;
}

export interface CreateTenantOffboardingAdaptersOptions {
  readonly pool: OffboardingDbPool;
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string;
  /**
   * Fail-closed default: destructive SQL, queue, and S3 deletions refuse to
   * execute unless `confirmDestructiveExecution === true` AND `legalHold !== true`.
   */
  readonly confirmDestructiveExecution?: boolean;
  /** Caller-asserted legal hold; persisted DB legal holds are also checked fail-closed. */
  readonly legalHold?: boolean;
  /** Tenant-scoped SQL tables to export/delete; must all be in `allowedTables`. */
  readonly tables?: readonly OffboardingSqlTableSpec[];
  /** Explicit allowlist of permitted SQL table names (defaults to DEFAULT_OFFBOARDING_SQL_TABLES). */
  readonly allowedTables?: ReadonlySet<string> | readonly string[];
  /** BullMQ-compatible queues to scan and purge tenant-scoped jobs from. */
  readonly queues?: readonly OffboardingQueueLike[];
  /** Optional S3-compatible client for tenant prefix deletion. */
  readonly s3Client?: OffboardingS3ClientLike;
  /** Optional explicit S3 prefix; must strictly stay inside `tenants/<tenantId>/`. */
  readonly s3Prefix?: string;
  /** Optional batch size for BullMQ job scanning (default 100, max 500). */
  readonly queueScanBatchSize?: number;
  /** Optional cap on jobs scanned per queue (default 10000). */
  readonly maxQueueJobsScanned?: number;
}

export interface TenantOffboardingAdapters {
  readonly s3Prefix: string;
  readonly backupErasureClaim: "NOT_CLAIMED";
  readonly exportSqlRows: () => Promise<Readonly<Record<string, number>>>;
  readonly deleteSqlTenantData: () => Promise<void>;
  readonly purgeQueueJobs: () => Promise<number>;
  readonly deleteS3Prefix: () => Promise<number>;
}

function assertSafeIdentifier(value: string, label: string): string {
  if (typeof value !== "string" || !SAFE_SQL_IDENTIFIER.test(value)) {
    throw new LifecycleContractError(`invalid SQL ${label} identifier: ${String(value)}`);
  }
  return value;
}

function assertTenantScopeSegment(value: string, label: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (
    !trimmed ||
    trimmed === LEGACY_PUBLICATION_FALLBACK ||
    trimmed.includes("..") ||
    !SAFE_TENANT_SEGMENT.test(trimmed)
  ) {
    throw new LifecycleContractError(`invalid ${label} for tenant offboarding`);
  }
  return trimmed;
}

/**
 * Validates and returns an S3 key prefix strictly scoped to `tenants/<tenantId>/`.
 * Rejects empty prefixes, root prefixes, path traversal, backslashes, null bytes,
 * URL-encoded traversal sequences, and cross-tenant prefixes.
 */
export function validateTenantS3Prefix(tenantId: string, requestedPrefix?: string): string {
  const safeTenantId = assertTenantScopeSegment(tenantId, "tenantId");
  const canonicalRoot = `tenants/${safeTenantId}/`;
  if (requestedPrefix === undefined) {
    return canonicalRoot;
  }
  if (typeof requestedPrefix !== "string") {
    throw new LifecycleContractError("S3 prefix must be a string");
  }
  const normalized = requestedPrefix.trim();
  if (!normalized || normalized === "/" || normalized === "tenants" || normalized === "tenants/") {
    throw new LifecycleContractError("S3 prefix cannot be empty or root-scoped");
  }
  if (
    normalized.startsWith("/") ||
    normalized.includes("\\") ||
    normalized.includes("\0") ||
    normalized.includes("..") ||
    /%2e/i.test(normalized) ||
    /%2f/i.test(normalized) ||
    /%5c/i.test(normalized)
  ) {
    throw new LifecycleContractError("S3 prefix contains prohibited path traversal or control characters");
  }
  if (!normalized.startsWith(canonicalRoot)) {
    throw new LifecycleContractError(
      `S3 prefix must be strictly scoped under ${canonicalRoot}`,
    );
  }
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

function validateTableSpecs(
  tables: readonly OffboardingSqlTableSpec[],
  allowedTables: ReadonlySet<string>,
): readonly OffboardingSqlTableSpec[] {
  const validated: OffboardingSqlTableSpec[] = [];
  const seen = new Set<string>();
  for (const spec of tables) {
    const table = assertSafeIdentifier(spec.table, "table");
    const tenantColumn = assertSafeIdentifier(spec.tenantColumn, "column");
    const applicationColumn =
      spec.applicationColumn !== undefined
        ? assertSafeIdentifier(spec.applicationColumn, "column")
        : undefined;
    if (PROTECTED_OFFBOARDING_TABLES.has(table)) {
      throw new LifecycleContractError(`table ${table} is protected and cannot be offboarded`);
    }
    if (!allowedTables.has(table)) {
      throw new LifecycleContractError(`table ${table} is not in the offboarding SQL allowlist`);
    }
    if (seen.has(table)) {
      throw new LifecycleContractError(`duplicate offboarding table specification: ${table}`);
    }
    seen.add(table);
    validated.push(
      Object.freeze({
        table,
        tenantColumn,
        ...(applicationColumn !== undefined ? { applicationColumn } : {}),
      }),
    );
  }
  return Object.freeze(validated);
}

async function withAdapterTx<T>(
  pool: OffboardingDbPool,
  installationId: string,
  applicationId: string,
  tenantId: string,
  readOnly: boolean,
  work: (client: OffboardingDbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query(
      `SELECT set_config('vibress.application_id', $1, true),
              set_config('vibress.tenant_id', $2, true),
              set_config('vibress.installation_id', $3, true)`,
      [applicationId, tenantId, installationId],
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

function extractStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function jobMatchesTenantScope(
  data: unknown,
  tenantId: string,
  applicationId: string,
): boolean {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const record = data as Record<string, unknown>;
  const nestedEnvelope =
    typeof record.envelope === "object" && record.envelope !== null
      ? (record.envelope as Record<string, unknown>)
      : null;

  const jobTenant =
    extractStringField(record, "tenantId") ??
    extractStringField(record, "publicationId") ??
    (nestedEnvelope ? extractStringField(nestedEnvelope, "tenantId") : undefined);

  if (jobTenant !== tenantId) {
    return false;
  }

  const jobApp =
    extractStringField(record, "applicationId") ??
    (nestedEnvelope ? extractStringField(nestedEnvelope, "applicationId") : undefined);

  if (jobApp !== undefined && jobApp !== applicationId) {
    return false;
  }
  return true;
}

const PURGEABLE_QUEUE_STATES = Object.freeze([
  "waiting",
  "delayed",
  "prioritized",
  "paused",
  "failed",
] as const);

/**
 * M02-E11 — Production-safe, fail-closed concrete adapter factory for
 * `executePersistedTenantOffboarding`.
 *
 * Guarantees:
 * - SQL export and deletion only touch allowlisted, non-protected tables using
 *   strictly parameterized queries bound to tenantId (+ applicationId) with
 *   transaction-local RLS `set_config` context.
 * - Destructive SQL, queue, and S3 operations fail closed unless
 *   `confirmDestructiveExecution === true` AND no active legal hold exists
 *   (both caller flag and persisted DB `legal_hold` check).
 * - S3 deletion is strictly bounded to `tenants/<tenantId>/` and rejects
 *   empty, root, cross-tenant, or traversal prefixes.
 * - `backupErasureClaim` is always `"NOT_CLAIMED"`.
 */
export function createTenantOffboardingAdapters(
  options: CreateTenantOffboardingAdaptersOptions,
): TenantOffboardingAdapters {
  const installationId = assertTenantScopeSegment(options.installationId, "installationId");
  const applicationId = assertTenantScopeSegment(options.applicationId, "applicationId");
  const tenantId = assertTenantScopeSegment(options.tenantId, "tenantId");

  const defaultAllowed = new Set(DEFAULT_OFFBOARDING_SQL_TABLES.map((t) => t.table));
  const allowedTables: ReadonlySet<string> = options.allowedTables
    ? new Set(options.allowedTables)
    : defaultAllowed;
  const tables = validateTableSpecs(
    options.tables ?? DEFAULT_OFFBOARDING_SQL_TABLES,
    allowedTables,
  );
  const s3Prefix = validateTenantS3Prefix(tenantId, options.s3Prefix);
  const confirmDestructive = options.confirmDestructiveExecution === true;
  const callerLegalHold = options.legalHold === true;
  const queues = options.queues ?? [];
  const batchSize = Math.max(1, Math.min(500, options.queueScanBatchSize ?? 100));
  const maxScan = Math.max(batchSize, options.maxQueueJobsScanned ?? 10_000);

  const assertDestructiveAllowed = (surface: string): void => {
    if (!confirmDestructive) {
      throw new LifecycleContractError(
        `destructive ${surface} offboarding refused: confirmDestructiveExecution must be true`,
      );
    }
    if (callerLegalHold) {
      throw new LifecycleContractError(
        `destructive ${surface} offboarding refused: active legal hold`,
      );
    }
  };

  const assertNoPersistedLegalHoldWithClient = async (
    client: OffboardingDbClient,
    surface: string,
  ): Promise<void> => {
    const holdRes = await client.query<{ legal_hold: boolean }>(
      `SELECT legal_hold FROM platform_tenant_offboarding_jobs
        WHERE installation_id = $1
          AND application_id = $2
          AND tenant_id = $3
          AND legal_hold = true
        LIMIT 1`,
      [installationId, applicationId, tenantId],
    );
    if (holdRes.rows.some((row) => row.legal_hold === true)) {
      throw new LifecycleContractError(
        `destructive ${surface} offboarding refused: persisted legal hold is active`,
      );
    }
  };

  const assertNoPersistedLegalHold = async (surface: string): Promise<void> => {
    if (!options.pool) {
      throw new LifecycleContractError(
        `destructive ${surface} offboarding refused: DB pool is required to verify persisted legal hold`,
      );
    }
    await withAdapterTx(
      options.pool,
      installationId,
      applicationId,
      tenantId,
      true,
      async (client) => {
        await assertNoPersistedLegalHoldWithClient(client, surface);
      },
    );
  };

  const exportSqlRows = async (): Promise<Readonly<Record<string, number>>> => {
    return withAdapterTx(
      options.pool,
      installationId,
      applicationId,
      tenantId,
      true,
      async (client) => {
        const counts: Record<string, number> = {};
        for (const spec of tables) {
          const sql = spec.applicationColumn
            ? `SELECT COUNT(*)::int AS count FROM "${spec.table}" WHERE "${spec.tenantColumn}" = $1 AND "${spec.applicationColumn}" = $2`
            : `SELECT COUNT(*)::int AS count FROM "${spec.table}" WHERE "${spec.tenantColumn}" = $1`;
          const params = spec.applicationColumn ? [tenantId, applicationId] : [tenantId];
          const res = await client.query<{ count: number | string }>(sql, params);
          const rawCount = res.rows[0]?.count ?? 0;
          const parsed = typeof rawCount === "number" ? rawCount : Number.parseInt(String(rawCount), 10);
          counts[spec.table] = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
        }
        return Object.freeze(counts);
      },
    );
  };

  const deleteSqlTenantData = async (): Promise<void> => {
    assertDestructiveAllowed("SQL");
    await withAdapterTx(
      options.pool,
      installationId,
      applicationId,
      tenantId,
      false,
      async (client) => {
        await assertNoPersistedLegalHoldWithClient(client, "SQL");

        for (const spec of tables) {
          const sql = spec.applicationColumn
            ? `DELETE FROM "${spec.table}" WHERE "${spec.tenantColumn}" = $1 AND "${spec.applicationColumn}" = $2`
            : `DELETE FROM "${spec.table}" WHERE "${spec.tenantColumn}" = $1`;
          const params = spec.applicationColumn ? [tenantId, applicationId] : [tenantId];
          await client.query(sql, params);
        }
      },
    );
  };

  const purgeQueueJobs = async (): Promise<number> => {
    assertDestructiveAllowed("QUEUE");
    await assertNoPersistedLegalHold("QUEUE");
    if (queues.length === 0) {
      return 0;
    }
    let purged = 0;
    for (const queue of queues) {
      let start = 0;
      let scanned = 0;
      while (scanned < maxScan) {
        const end = start + batchSize - 1;
        const jobs = await queue.getJobs(PURGEABLE_QUEUE_STATES, start, end);
        if (!jobs || jobs.length === 0) {
          break;
        }
        scanned += jobs.length;
        let removedInBatch = 0;
        for (const job of jobs) {
          if (jobMatchesTenantScope(job.data, tenantId, applicationId)) {
            await job.remove();
            purged += 1;
            removedInBatch += 1;
          }
        }
        if (jobs.length < batchSize) {
          break;
        }
        // Adjust offset by remaining non-removed jobs so no entries are skipped.
        start += jobs.length - removedInBatch;
      }
    }
    return purged;
  };

  const deleteS3Prefix = async (): Promise<number> => {
    assertDestructiveAllowed("OBJECT_STORAGE");
    await assertNoPersistedLegalHold("OBJECT_STORAGE");
    if (!options.s3Client) {
      throw new LifecycleContractError(
        "OBJECT_STORAGE offboarding adapter requires an s3Client instance",
      );
    }
    let deletedTotal = 0;
    let continuationToken: string | undefined;
    do {
      const page = await options.s3Client.listKeys(s3Prefix, continuationToken);
      const safeKeys: string[] = [];
      for (const key of page.keys) {
        if (!key.startsWith(s3Prefix) || key.includes("..")) {
          throw new LifecycleContractError(
            `refusing S3 deletion outside tenant prefix ${s3Prefix}`,
          );
        }
        safeKeys.push(key);
      }
      if (safeKeys.length > 0) {
        deletedTotal += await options.s3Client.deleteKeys(safeKeys);
      }
      continuationToken = page.nextContinuationToken;
    } while (continuationToken);
    return deletedTotal;
  };

  return Object.freeze({
    s3Prefix,
    backupErasureClaim: "NOT_CLAIMED" as const,
    exportSqlRows,
    deleteSqlTenantData,
    purgeQueueJobs,
    deleteS3Prefix,
  });
}
