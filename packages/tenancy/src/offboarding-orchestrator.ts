export interface OffboardingDbClient {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly TRow[] }>;
  release(): void;
}

export interface OffboardingDbPool {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly TRow[] }>;
  connect(): Promise<OffboardingDbClient>;
}

import {
  advanceOffboardingJournal,
  buildExportManifest,
  buildOffboardingPlan,
  createOffboardingJournal,
  createTenantTombstone,
  LifecycleContractError,
  reconcileOffboarding,
  type LifecycleSurface,
  type OffboardingJournalEntry,
  type RetentionPolicy,
} from "./lifecycle";
import { assertVerifiedScope, type VerifiedScope } from "./scope";

export interface DestructiveAuthorization {
  readonly approvedBy: string;
  readonly reason: string;
}

export interface LegalHoldRelease {
  readonly releasedBy: string;
  readonly reason: string;
}

export interface PersistedOffboardingOptions {
  readonly pool: OffboardingDbPool;
  readonly installationId: string;
  readonly scope: VerifiedScope;
  readonly legalHold: boolean;
  readonly legalHoldRelease?: LegalHoldRelease;
  /**
   * Execution is inert by default: without `executeDestructive: true` plus a
   * `destructiveAuthorization` record and the `tenant.offboard` permission,
   * no delete callback runs and no tombstone is written.
   */
  readonly executeDestructive?: boolean;
  readonly destructiveAuthorization?: DestructiveAuthorization;
  readonly retentionBySurface?: Readonly<Partial<Record<LifecycleSurface, RetentionPolicy>>>;
  readonly reason: string;
  readonly surfaces: readonly LifecycleSurface[];
  readonly exportSqlRows: () => Promise<Readonly<Record<string, number>>>;
  readonly deleteSqlTenantData: () => Promise<void>;
  readonly purgeQueueJobs: () => Promise<number>;
  readonly deleteS3Prefix?: () => Promise<number>;
}

export type PersistedOffboardingStatus =
  | "COMPLETED"
  | "BACKUP_RETENTION_PENDING"
  | "BLOCKED_LEGAL_HOLD"
  | "DRY_RUN";

export interface PersistedOffboardingResult {
  readonly jobId: string;
  readonly status: PersistedOffboardingStatus;
  readonly exportDigest: string;
  readonly purgedQueueJobs: number;
  readonly deletedS3Objects: number;
  readonly tombstoneDigest: string | null;
  readonly backupErasureClaim: "NOT_CLAIMED";
}

const EXECUTABLE_SURFACES: ReadonlySet<LifecycleSurface> = new Set([
  "POSTGRES",
  "OBJECT_STORAGE",
  "QUEUE",
]);

interface StoredJobRow {
  readonly status: string;
  readonly legal_hold: boolean;
  readonly journal_entries_json: unknown;
  readonly legal_hold_release_json: unknown;
}

function parseJournal(raw: unknown, surfaces: readonly LifecycleSurface[]): readonly OffboardingJournalEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const allowed = new Set<string>(surfaces);
  const statuses = new Set(["PENDING", "EXPORTED", "DELETED", "FAILED", "SKIPPED_LEGAL_HOLD"]);
  const entries: OffboardingJournalEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return null;
    const e = item as Record<string, unknown>;
    if (typeof e.surface !== "string" || !allowed.has(e.surface)) return null;
    if (typeof e.status !== "string" || !statuses.has(e.status)) return null;
    if (typeof e.attemptCount !== "number") return null;
    entries.push(Object.freeze({
      surface: e.surface as LifecycleSurface,
      status: e.status as OffboardingJournalEntry["status"],
      attemptCount: e.attemptCount,
      ...(typeof e.lastError === "string" ? { lastError: e.lastError } : {}),
    }));
  }
  const seen = new Set(entries.map((e) => e.surface));
  if (seen.size !== surfaces.length || surfaces.some((s) => !seen.has(s))) return null;
  return Object.freeze(entries);
}

/**
 * M02 Track C — Persisted, idempotent tenant offboarding orchestrator.
 * Writes durable job state to platform_tenant_offboarding_jobs and durable
 * resurrection-blocking tombstones to platform_tenant_tombstones.
 *
 * Safety contract (M02-E11 inert completion): execution is inert by default.
 * Delete callbacks and the tombstone write run only when the caller supplies
 * `executeDestructive: true`, a `destructiveAuthorization` record, and the
 * `tenant.offboard` permission on the verified scope. A persisted legal hold
 * is authoritative — a caller-supplied `legalHold: false` cannot clear it;
 * release requires an explicit `legalHoldRelease` record. BACKUPS surfaces
 * never complete here (`BACKUP_RETENTION_PENDING`); `backupErasureClaim`
 * stays `NOT_CLAIMED`. No production caller wires this today.
 */
async function withScopedTx<T>(
  pool: OffboardingDbPool,
  installationId: string,
  applicationId: string,
  tenantId: string,
  work: (client: OffboardingDbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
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

export async function executePersistedTenantOffboarding(
  options: PersistedOffboardingOptions,
): Promise<PersistedOffboardingResult> {
  assertVerifiedScope(options.scope);
  const { pool, installationId, scope } = options;
  if (!scope.authorization.permissions.includes("tenant.offboard")) {
    throw new LifecycleContractError("tenant offboarding requires the tenant.offboard permission");
  }
  if (options.legalHold && options.legalHoldRelease) {
    throw new LifecycleContractError("cannot simultaneously assert and release a legal hold");
  }
  const jobId = `offboard:${installationId}:${scope.applicationId}:${scope.tenantId}`;

  const { existingTombstone, existing } = await withScopedTx(
    pool,
    installationId,
    scope.applicationId,
    scope.tenantId,
    async (client) => {
      const tombstoneRes = await client.query<{ digest: string }>(
        `SELECT digest FROM platform_tenant_tombstones
          WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3`,
        [installationId, scope.applicationId, scope.tenantId],
      );
      const jobRes = await client.query<StoredJobRow>(
        `SELECT status, legal_hold, journal_entries_json, legal_hold_release_json
           FROM platform_tenant_offboarding_jobs WHERE id = $1`,
        [jobId],
      );
      return {
        existingTombstone: tombstoneRes.rows[0],
        existing: jobRes.rows[0],
      };
    },
  );
  if (existingTombstone) {
    throw new LifecycleContractError(
      `tenant ${scope.tenantId} is already tombstoned (${existingTombstone.digest.slice(0, 12)})`,
    );
  }

  const counts = await options.exportSqlRows();
  const manifest = buildExportManifest(scope, {
    applicationId: scope.applicationId,
    tenantId: scope.tenantId,
    surfaces: options.surfaces,
    recordCounts: counts,
  });

  // Authoritative legal hold: a persisted hold survives caller `false`; only an
  // explicit release record (actor + reason) clears it.
  const persistedHold = existing?.legal_hold === true;
  const release = options.legalHoldRelease;
  if (release && (!release.releasedBy.trim() || !release.reason.trim())) {
    throw new LifecycleContractError("legal hold release requires releasedBy and reason");
  }
  const releasedNow = persistedHold && Boolean(release);
  const effectiveHold = persistedHold ? !releasedNow : options.legalHold;
  const releaseRecord = releasedNow
    ? { releasedBy: release!.releasedBy, reason: release!.reason, releasedAt: new Date().toISOString() }
    : (existing?.legal_hold_release_json ?? null);

  const retention: RetentionPolicy[] = options.surfaces.map((surface) =>
    options.retentionBySurface?.[surface] ?? { surface, maxRetentionDays: 0, legalHold: effectiveHold },
  );
  const plan = buildOffboardingPlan(scope, {
    applicationId: scope.applicationId,
    tenantId: scope.tenantId,
    exportRequired: true,
    surfaces: options.surfaces,
    retention,
  });

  let journal = parseJournal(existing?.journal_entries_json, plan.surfaces) ?? createOffboardingJournal(plan);
  if (effectiveHold) {
    journal = Object.freeze(journal.map((entry) =>
      entry.status === "DELETED"
        ? entry
        : Object.freeze({ ...entry, status: "SKIPPED_LEGAL_HOLD" as const }),
    ));
  } else if (persistedHold && releasedNow) {
    journal = Object.freeze(journal.map((entry) =>
      entry.status === "SKIPPED_LEGAL_HOLD"
        ? Object.freeze({ ...entry, status: "PENDING" as const })
        : entry,
    ));
  }

  const persistJob = async (status: string, entries: readonly OffboardingJournalEntry[]): Promise<void> => {
    await withScopedTx(pool, installationId, scope.applicationId, scope.tenantId, async (client) => {
      await client.query(
        `INSERT INTO platform_tenant_offboarding_jobs
           (id, installation_id, application_id, tenant_id, requested_by, status, legal_hold, export_manifest_digest, surfaces_json, journal_entries_json, legal_hold_release_json, backup_erasure_claim)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, 'NOT_CLAIMED')
         ON CONFLICT (id) DO UPDATE
           SET status = EXCLUDED.status,
               legal_hold = EXCLUDED.legal_hold,
               export_manifest_digest = EXCLUDED.export_manifest_digest,
               surfaces_json = EXCLUDED.surfaces_json,
               journal_entries_json = EXCLUDED.journal_entries_json,
               legal_hold_release_json = COALESCE(EXCLUDED.legal_hold_release_json, platform_tenant_offboarding_jobs.legal_hold_release_json),
               updated_at = now()`,
        [
          jobId,
          installationId,
          scope.applicationId,
          scope.tenantId,
          scope.principal.id,
          status,
          effectiveHold,
          manifest.digest,
          JSON.stringify(options.surfaces),
          JSON.stringify(entries),
          releaseRecord === null ? null : JSON.stringify(releaseRecord),
        ],
      );
    });
  };

  if (effectiveHold) {
    await persistJob("BLOCKED_LEGAL_HOLD", journal);
    return Object.freeze({
      jobId,
      status: "BLOCKED_LEGAL_HOLD",
      exportDigest: manifest.digest,
      purgedQueueJobs: 0,
      deletedS3Objects: 0,
      tombstoneDigest: null,
      backupErasureClaim: "NOT_CLAIMED",
    });
  }

  const wantsExecute = options.executeDestructive === true;
  if (!wantsExecute) {
    await persistJob("DRY_RUN", journal);
    return Object.freeze({
      jobId,
      status: "DRY_RUN",
      exportDigest: manifest.digest,
      purgedQueueJobs: 0,
      deletedS3Objects: 0,
      tombstoneDigest: null,
      backupErasureClaim: "NOT_CLAIMED",
    });
  }

  const authorization = options.destructiveAuthorization;
  if (!authorization?.approvedBy.trim() || !authorization.reason.trim()) {
    throw new LifecycleContractError(
      "destructive offboarding execution requires a destructiveAuthorization record (approvedBy + reason)",
    );
  }
  if (!scope.authorization.permissions.includes("tenant.offboard")) {
    throw new LifecycleContractError("destructive offboarding execution requires the tenant.offboard permission");
  }
  for (const surface of plan.surfaces) {
    if (surface === "BACKUPS") continue;
    if (!EXECUTABLE_SURFACES.has(surface)) {
      throw new LifecycleContractError(
        `offboarding surface ${surface} has no execution adapter; refusing destructive execution`,
      );
    }
    if (surface === "OBJECT_STORAGE" && !options.deleteS3Prefix) {
      throw new LifecycleContractError("OBJECT_STORAGE surface requires a deleteS3Prefix adapter");
    }
  }

  await persistJob("EXECUTING", journal);
  let purgedQueueJobs = 0;
  let deletedS3Objects = 0;
  const deleted = new Set(journal.filter((e) => e.status === "DELETED").map((e) => e.surface));

  const runSurface = async (
    surface: LifecycleSurface,
    run: () => Promise<void>,
  ): Promise<void> => {
    if (deleted.has(surface)) return;
    try {
      await run();
    } catch (err) {
      journal = advanceOffboardingJournal(journal, surface, {
        status: "FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
      await persistJob("EXECUTING", journal);
      throw err;
    }
    journal = advanceOffboardingJournal(journal, surface, { status: "DELETED" });
    deleted.add(surface);
    await persistJob("EXECUTING", journal);
  };

  if (plan.surfaces.includes("QUEUE")) {
    await runSurface("QUEUE", async () => {
      purgedQueueJobs = await options.purgeQueueJobs();
    });
  }
  if (plan.surfaces.includes("OBJECT_STORAGE")) {
    await runSurface("OBJECT_STORAGE", async () => {
      deletedS3Objects = await options.deleteS3Prefix!();
    });
  }
  if (plan.surfaces.includes("POSTGRES")) {
    await runSurface("POSTGRES", async () => {
      await options.deleteSqlTenantData();
    });
  }

  const executedSurfaces = journal.filter((e) => e.status === "DELETED").map((e) => e.surface);
  const reconciliation = reconcileOffboarding(plan, executedSurfaces);
  let finalStatus: PersistedOffboardingStatus;
  if (reconciliation.complete) {
    finalStatus = "COMPLETED";
  } else if (
    reconciliation.missingSurfaces.length === 1 &&
    reconciliation.missingSurfaces[0] === "BACKUPS"
  ) {
    finalStatus = "BACKUP_RETENTION_PENDING";
  } else {
    throw new LifecycleContractError(
      `offboarding cannot complete: ${reconciliation.reasons.join("; ")}`,
    );
  }

  const tombstone = createTenantTombstone({
    installationId,
    applicationId: scope.applicationId,
    tenantId: scope.tenantId,
    offboardedAt: Date.now(),
    reason: options.reason,
  });

  await withScopedTx(pool, installationId, scope.applicationId, scope.tenantId, async (client) => {
    await client.query(
      `INSERT INTO platform_tenant_tombstones
         (installation_id, application_id, tenant_id, reason, digest, backup_erasure_claim)
       VALUES ($1, $2, $3, $4, $5, 'NOT_CLAIMED')
       ON CONFLICT (installation_id, application_id, tenant_id) DO NOTHING`,
      [installationId, scope.applicationId, scope.tenantId, options.reason, tombstone.digest],
    );
    await client.query(
      `UPDATE platform_tenant_offboarding_jobs
          SET status = $2, journal_entries_json = $3::jsonb, updated_at = now()
        WHERE id = $1`,
      [jobId, finalStatus, JSON.stringify(journal)],
    );
  });

  return Object.freeze({
    jobId,
    status: finalStatus,
    exportDigest: manifest.digest,
    purgedQueueJobs,
    deletedS3Objects,
    tombstoneDigest: tombstone.digest,
    backupErasureClaim: "NOT_CLAIMED",
  });
}

export async function assertPersistedNotTombstoned(
  pool: OffboardingDbPool,
  installationId: string,
  applicationId: string,
  tenantId: string,
): Promise<void> {
  const res = await withScopedTx(pool, installationId, applicationId, tenantId, (client) =>
    client.query<{ digest: string }>(
      `SELECT digest FROM platform_tenant_tombstones
        WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3`,
      [installationId, applicationId, tenantId],
    ),
  );
  if (res.rows[0]) {
    throw new LifecycleContractError(
      `tenant ${tenantId} is tombstoned (${res.rows[0].digest.slice(0, 12)}) and cannot be resurrected`,
    );
  }
}
