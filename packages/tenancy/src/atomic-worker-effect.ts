import { assertVerifiedScope, type VerifiedScope } from "./scope";
import {
  verifyWorkerEnvelope,
  workerOperationDigest,
  WorkerEnvelopeError,
  type WorkerEnvelope,
  type WorkerVerificationContext,
} from "./worker-envelope";
import type { ScopedTransaction, TenantUnitOfWorkRunner } from "./unit-of-work";

/**
 * M02: one committed SQL effect per installation/application/tenant/nonce.
 *
 * The unique index and the protected SQL effect MUST share the same PostgreSQL
 * transaction. A BullMQ acknowledgment is safe only after this call resolves.
 * Do not perform S3, HTTP, email, or other external effects inside sqlEffect:
 * PostgreSQL cannot commit them atomically.
 *
 * This is an opt-in primitive, not a replacement for the CMS publication jobs
 * or a claim that the existing Worker is wired to this contract.
 */
export interface AtomicWorkerSqlEffectOptions {
  readonly envelope: WorkerEnvelope;
  readonly verification: Omit<WorkerVerificationContext, "seenNonces">;
  readonly scope: VerifiedScope;
  readonly unitOfWork: TenantUnitOfWorkRunner;
  /**
   * Recheck current authority inside the SAME scoped PostgreSQL transaction.
   * The implementation must share a database lock/epoch fence with revocation.
   * An ordinary pre-transaction cache check does not satisfy this contract.
   */
  readonly assertCurrentAuthority: (
    transaction: ScopedTransaction,
    envelope: WorkerEnvelope,
  ) => Promise<void>;
  /** SQL-only protected effect; use the supplied transaction for every query. */
  readonly sqlEffect: (
    transaction: ScopedTransaction,
    envelope: WorkerEnvelope,
  ) => Promise<void>;
}

export type AtomicWorkerEffectOutcome =
  | { readonly status: "applied"; readonly operationDigest: string }
  | { readonly status: "already_committed"; readonly operationDigest: string };

export class AtomicWorkerEffectError extends Error {
  readonly code: "IDENTITY_CONFLICT" | "RECEIPT_UNAVAILABLE" | "INVALID_EFFECT";
  constructor(code: AtomicWorkerEffectError["code"], message: string) {
    super(message);
    this.name = "AtomicWorkerEffectError";
    this.code = code;
  }
}

interface ReceiptRow {
  readonly principal_id: string;
  readonly job_type: string;
  readonly schema_revision: string;
  readonly payload_digest: string;
}

// The INSERT takes PostgreSQL's unique-index lock. A concurrent conflict
// waits for the first transaction's outcome. If the first rolls back, exactly
// one contender may insert and execute; if it commits, others skip the effect.
// The receipt is inserted before sqlEffect but is NOT visible until the entire
// transaction commits. Thus a crash between the INSERT and effect does not
// persist a consumed nonce or lose acknowledged work.
const CLAIM_SQL = [
  "INSERT INTO platform_worker_effect_receipts",
  "  (installation_id, application_id, tenant_id, nonce,",
  "   principal_id, job_type, schema_revision, payload_digest)",
  "VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
  "ON CONFLICT (installation_id, application_id, tenant_id, nonce)",
  "DO NOTHING",
  "RETURNING payload_digest",
].join("\n");

const RECEIPT_SQL = [
  "SELECT principal_id, job_type, schema_revision, payload_digest",
  "FROM platform_worker_effect_receipts",
  "WHERE installation_id = $1 AND application_id = $2",
  "  AND tenant_id = $3 AND nonce = $4",
].join("\n");

export async function runAtomicWorkerSqlEffect(
  options: AtomicWorkerSqlEffectOptions,
): Promise<AtomicWorkerEffectOutcome> {
  // A local Set or file-backed nonce cache is never an atomic replay guard.
  const {
    secret,
    keyRegistry,
    expectedApplicationId,
    expectedInstallationId,
    now,
    maxAgeSeconds,
    revokedPrincipalIds,
  } = options.verification;
  const envelope = verifyWorkerEnvelope(options.envelope, {
    ...(secret === undefined ? {} : { secret }),
    ...(keyRegistry === undefined ? {} : { keyRegistry }),
    expectedApplicationId,
    expectedInstallationId,
    now,
    ...(maxAgeSeconds === undefined ? {} : { maxAgeSeconds }),
    ...(revokedPrincipalIds === undefined ? {} : { revokedPrincipalIds }),
  });
  assertVerifiedScope(options.scope);
  if (
    envelope.applicationId !== options.scope.applicationId ||
    envelope.tenantId !== options.scope.tenantId ||
    envelope.principalId !== options.scope.principal.id
  ) {
    throw new WorkerEnvelopeError(
      "SCOPE_MISMATCH",
      "worker identity does not match the server-verified scope",
    );
  }
  if (
    typeof options.assertCurrentAuthority !== "function" ||
    typeof options.sqlEffect !== "function"
  ) {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "a transactional authority fence and SQL effect are required",
    );
  }
  if (Buffer.byteLength(envelope.nonce, "utf8") > 256) {
    throw new WorkerEnvelopeError("INVALID_NONCE", "nonce exceeds 256 bytes");
  }

  const digest = workerOperationDigest(envelope);
  const identity = [
    envelope.installationId,
    envelope.applicationId,
    envelope.tenantId,
    envelope.nonce,
  ] as const;

  // Do NOT retry an unknown COMMIT outcome inside this callback. Let the
  // Worker retry the SAME immutable operation ID and reconcile via this
  // durable receipt. The Unit of Work destroys ambiguous connections.
  return options.unitOfWork.run(options.scope, async (transaction) => {
    await options.assertCurrentAuthority(transaction, envelope);
    if (workerOperationDigest(envelope) !== digest) {
      throw new AtomicWorkerEffectError(
        "IDENTITY_CONFLICT",
        "authenticated operation changed during authorization",
      );
    }

    const claimed = await transaction.query<{ payload_digest: string }>(
      CLAIM_SQL,
      [
        ...identity,
        envelope.principalId,
        envelope.jobType,
        envelope.schemaRevision,
        digest,
      ],
    );
    if (claimed.rows.length === 1) {
      if (claimed.rows[0]?.payload_digest !== digest) {
        throw new AtomicWorkerEffectError(
          "IDENTITY_CONFLICT",
          "inserted receipt has an unexpected digest",
        );
      }
      await options.sqlEffect(transaction, envelope);
      // The same authenticated payload must survive all awaited callbacks.
      // If trusted code mutated it, roll back BOTH the effect and receipt.
      if (workerOperationDigest(envelope) !== digest) {
        throw new AtomicWorkerEffectError(
          "IDENTITY_CONFLICT",
          "authenticated operation changed during SQL effect",
        );
      }
      return { status: "applied" as const, operationDigest: digest };
    }
    if (claimed.rows.length !== 0) {
      throw new AtomicWorkerEffectError(
        "RECEIPT_UNAVAILABLE",
        "unexpected receipt insertion result",
      );
    }

    const existing = await transaction.query<ReceiptRow>(
      RECEIPT_SQL,
      identity,
    );
    const row = existing.rows[0];
    if (!row || existing.rows.length !== 1) {
      throw new AtomicWorkerEffectError(
        "RECEIPT_UNAVAILABLE",
        "conflicting receipt is not visible in the verified scope",
      );
    }
    if (
      row.payload_digest !== digest ||
      row.principal_id !== envelope.principalId ||
      row.job_type !== envelope.jobType ||
      row.schema_revision !== envelope.schemaRevision
    ) {
      throw new AtomicWorkerEffectError(
        "IDENTITY_CONFLICT",
        "operation identity was reused with different authenticated claims",
      );
    }
    return { status: "already_committed" as const, operationDigest: digest };
  });
}

export interface PruneWorkerReceiptsOptions {
  readonly scope: VerifiedScope;
  readonly installationId: string;
  readonly unitOfWork: TenantUnitOfWorkRunner;
  readonly retentionDays: number;
  readonly legalHold: boolean;
  readonly now?: Date;
  /** Maximum signing-envelope acceptance window in seconds (default 300). Retention must exceed this window. */
  readonly maxEnvelopeAgeSeconds?: number;
  /** When true, caller must explicitly confirm queue drain before receipt pruning is permitted. */
  readonly requireQueueDrained?: boolean;
  /** Explicit queue-drain confirmation required when `requireQueueDrained` is true. */
  readonly queueDrainedConfirmed?: boolean;
  /** Mandatory authorization hook checked fail-closed before issuing any DELETE. */
  readonly assertRetentionAuthorized: () => Promise<void>;
  /** Mandatory authoritative legal-hold resolver executed inside the scoped DB transaction. */
  readonly resolveAuthoritativeLegalHold: (
    tx: ScopedTransaction,
  ) => Promise<boolean>;
  /** Mandatory authoritative queue-drain verifier executed before issuing any DELETE. */
  readonly verifyQueueDrained: () => Promise<boolean>;
}

/**
 * Bounded retention pruning for expired worker receipts.
 * Fails closed if legalHold is active, retentionDays < 1, retention window does
 * not exceed the envelope replay window, queue drain is unconfirmed, or
 * retention authorization rejects.
 */
export async function pruneExpiredWorkerReceipts(
  options: PruneWorkerReceiptsOptions,
): Promise<{ readonly deletedCount: number; readonly cutoffIso: string }> {
  assertVerifiedScope(options.scope);
  if (options.legalHold) {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "cannot prune worker receipts while legal hold is active",
    );
  }
  if (!Number.isInteger(options.retentionDays) || options.retentionDays < 1) {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "retentionDays must be an integer >= 1",
    );
  }
  const maxEnvelopeAgeSeconds = options.maxEnvelopeAgeSeconds ?? 300;
  if (!Number.isFinite(maxEnvelopeAgeSeconds) || maxEnvelopeAgeSeconds < 0) {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "maxEnvelopeAgeSeconds must be a non-negative number",
    );
  }
  if (options.retentionDays * 86_400 <= maxEnvelopeAgeSeconds) {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "retentionDays must exceed maxEnvelopeAgeSeconds replay window",
    );
  }
  if (options.requireQueueDrained && options.queueDrainedConfirmed !== true) {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "cannot prune worker receipts before queue drain is confirmed",
    );
  }
  if (!options.installationId.trim()) {
    throw new AtomicWorkerEffectError("INVALID_EFFECT", "installationId is required");
  }
  if (typeof options.assertRetentionAuthorized !== "function") {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "authoritative retention authorization verifier is required",
    );
  }
  if (typeof options.verifyQueueDrained !== "function") {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "authoritative queue drain verifier is required",
    );
  }
  if (typeof options.resolveAuthoritativeLegalHold !== "function") {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "authoritative legal-hold resolver is required",
    );
  }
  await options.assertRetentionAuthorized();
  const drained = await options.verifyQueueDrained();
  if (!drained) {
    throw new AtomicWorkerEffectError(
      "INVALID_EFFECT",
      "authoritative queue drain check failed before receipt pruning",
    );
  }
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - options.retentionDays * 86_400_000);
  const cutoffIso = cutoff.toISOString();
  const deletedCount = await options.unitOfWork.run(options.scope, async (tx) => {
    const held = await options.resolveAuthoritativeLegalHold(tx);
    if (held) {
      throw new AtomicWorkerEffectError(
        "INVALID_EFFECT",
        "cannot prune worker effect receipts while authoritative legal hold is active",
      );
    }
    const result = await tx.query<{ readonly nonce: string }>(
      [
        "DELETE FROM platform_worker_effect_receipts",
        "WHERE installation_id = $1",
        "  AND application_id = $2",
        "  AND tenant_id = $3",
        "  AND recorded_at < $4",
        "RETURNING nonce",
      ].join("\n"),
      [
        options.installationId,
        options.scope.applicationId,
        options.scope.tenantId,
        cutoffIso,
      ],
    );
    return result.rows.length;
  });
  return { deletedCount, cutoffIso };
}

export interface ProductionRetentionAuthorityConfig {
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string;
  readonly authorizeRetention: () => Promise<void>;
  readonly countPendingQueueJobs: () => Promise<number>;
}

/**
 * Binds mandatory worker-receipt retention verification to trusted production
 * authorities: operator/policy retention authorization, live queue depth, and
 * transactional DB installation/legal-hold state.
 */
export function createProductionWorkerRetentionVerifiers(
  config: ProductionRetentionAuthorityConfig,
): Pick<
  PruneWorkerReceiptsOptions,
  "assertRetentionAuthorized" | "verifyQueueDrained" | "resolveAuthoritativeLegalHold"
> {
  return {
    assertRetentionAuthorized: async () => {
      await config.authorizeRetention();
    },
    verifyQueueDrained: async () => {
      const pending = await config.countPendingQueueJobs();
      return Number.isInteger(pending) && pending === 0;
    },
    resolveAuthoritativeLegalHold: async (tx) => {
      const installRes = await tx.query<{ readonly id: string }>(
        `SELECT id
           FROM public.platform_installations
          WHERE id = $1
            AND application_id = $2
          LIMIT 1`,
        [config.installationId, config.applicationId],
      );
      if (installRes.rows.length !== 1) {
        // Fail closed if the installation record is missing.
        return true;
      }
      const holdRes = await tx.query<{ readonly id: string }>(
        `SELECT id
           FROM public.platform_tenant_offboarding_jobs
          WHERE installation_id = $1
            AND application_id = $2
            AND tenant_id = $3
            AND (legal_hold = true OR status = 'BLOCKED_LEGAL_HOLD')
          LIMIT 1`,
        [config.installationId, config.applicationId, config.tenantId],
      );
      return holdRes.rows.length > 0;
    },
  };
}
