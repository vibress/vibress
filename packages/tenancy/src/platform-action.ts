import {
  asApplicationId,
  asInstallationId,
  asTenantId,
  type InstallationId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import type { ReadyV2AuthorityFence } from "./ready-v2-fence";
import {
  runAtomicWorkerSqlEffect,
  type AtomicWorkerEffectOutcome,
} from "./atomic-worker-effect";
import {
  resolveVerifiedScope,
  type ScopeResolver,
  type VerifiedScope,
} from "./scope";
import type {
  ScopedTransaction,
  TenantUnitOfWorkRunner,
} from "./unit-of-work";
import {
  verifyWorkerEnvelope,
  type WorkerEnvelope,
  type WorkerVerificationContext,
} from "./worker-envelope";

/**
 * M02 Track A — durable platform action job.
 *
 * A job is one signed WorkerEnvelope plus optional trace metadata. The queue
 * job id is a delivery concern; the durable idempotency identity is the
 * envelope's (installation, application, tenant, nonce). Re-delivery of the
 * same envelope must converge on the receipt ledger, never re-run the effect.
 *
 * This executor is deliberately transport-agnostic so the BullMQ adapter, a
 * test harness and a future managed queue adapter all execute the same code.
 */
export interface PlatformActionJob {
  readonly envelope: unknown;
  readonly traceparent?: string;
}

export interface PlatformActionPrincipalResolver {
  resolve(input: {
    readonly applicationId: string;
    readonly principalId: string;
  }): Promise<VerifiedPrincipal | null>;
}

export interface PlatformActionHandlerInput {
  readonly transaction: ScopedTransaction;
  readonly scope: VerifiedScope;
  readonly envelope: WorkerEnvelope;
}

export type PlatformActionHandler = (
  input: PlatformActionHandlerInput,
) => Promise<void>;

export interface PlatformActionRecoveryFence {
  assertWritable(): Promise<void>;
}

export interface PlatformActionExecutorOptions {
  readonly verification: Omit<WorkerVerificationContext, "seenNonces">;
  readonly principals: PlatformActionPrincipalResolver;
  readonly memberships: ScopeResolver;
  readonly unitOfWork: TenantUnitOfWorkRunner;
  readonly handlers: Readonly<Record<string, PlatformActionHandler>>;
  readonly policyVersion: string;
  readonly recoveryFence?: PlatformActionRecoveryFence;
  readonly installationId?: InstallationId | string;
  readonly readyV2Fence?: ReadyV2AuthorityFence;
  /**
   * Required. It runs inside the SAME scoped PostgreSQL transaction as the
   * receipt and the effect. It must read the authoritative membership under a
   * lock/epoch fence shared with revocation. A pre-transaction cache check is
   * not sufficient and is rejected by the atomic receipt helper.
   */
  readonly assertCurrentAuthority: (
    transaction: ScopedTransaction,
    envelope: WorkerEnvelope,
    scope: VerifiedScope,
  ) => Promise<void>;
}

export type PlatformActionJobOutcome =
  | (AtomicWorkerEffectOutcome & {
      readonly action: string;
      readonly principalId: string;
      readonly tenantId: string;
      readonly applicationId: string;
    });

export class PlatformActionJobError extends Error {
  readonly code:
    | "INVALID_JOB"
    | "PRINCIPAL_NOT_FOUND"
    | "HANDLER_NOT_FOUND"
    | "SCOPE_INVALID";
  constructor(code: PlatformActionJobError["code"], message: string) {
    super(message);
    this.name = "PlatformActionJobError";
    this.code = code;
  }
}

function assertJobShape(job: unknown): PlatformActionJob {
  if (
    typeof job !== "object" ||
    job === null ||
    !("envelope" in job) ||
    typeof (job as PlatformActionJob).envelope !== "object" ||
    (job as PlatformActionJob).envelope === null
  ) {
    throw new PlatformActionJobError(
      "INVALID_JOB",
      "platform action job must contain a signed envelope",
    );
  }
  return job as PlatformActionJob;
}

/**
 * Executes one platform action exactly once per durable operation identity.
 *
 * Ordering is security-critical:
 * 1. authenticate the signed envelope;
 * 2. resolve the current principal and membership;
 * 3. select a registered handler;
 * 4. open one tenant transaction and re-check authority inside it;
 * 5. claim the durable receipt and run the SQL-only handler;
 * 6. commit receipt + effect together, then acknowledge the queue job.
 *
 * A missing principal, inactive membership or unregistered handler fails the
 * job before any receipt is written. A handler failure rolls back both the
 * receipt and the effect, so a retry is safe.
 */
export async function executePlatformActionJob(
  input: unknown,
  options: PlatformActionExecutorOptions,
): Promise<PlatformActionJobOutcome> {
  if (options.recoveryFence) {
    await options.recoveryFence.assertWritable();
  }
  const job = assertJobShape(input);
  const envelope = verifyWorkerEnvelope(
    job.envelope as WorkerEnvelope,
    options.verification,
  );

  const principal = await options.principals.resolve({
    applicationId: envelope.applicationId,
    principalId: envelope.principalId,
  });
  if (!principal) {
    throw new PlatformActionJobError(
      "PRINCIPAL_NOT_FOUND",
      "the authenticated principal no longer exists for this application",
    );
  }

  let scope: VerifiedScope;
  try {
    scope = await resolveVerifiedScope(options.memberships, {
      applicationId: asApplicationId(envelope.applicationId),
      tenantId: asTenantId(envelope.tenantId),
      principal,
      policyVersion: options.policyVersion,
    });
  } catch (error) {
    throw new PlatformActionJobError(
      "SCOPE_INVALID",
      error instanceof Error
        ? `the authenticated job has no valid tenant scope: ${error.message}`
        : "the authenticated job has no valid tenant scope",
    );
  }

  if (options.readyV2Fence) {
    const resolvedInstallationId = options.installationId
      ? asInstallationId(options.installationId)
      : undefined;
    if (!resolvedInstallationId) {
      throw new PlatformActionJobError(
        "SCOPE_INVALID",
        "installationId is required when readyV2Fence is configured",
      );
    }
    await options.readyV2Fence.assertReadyV2({
      principalId: principal.id,
      applicationId: asApplicationId(envelope.applicationId),
      installationId: resolvedInstallationId,
      tenantId: asTenantId(envelope.tenantId),
    });
  }

  const handler = options.handlers[envelope.jobType];
  if (typeof handler !== "function") {
    throw new PlatformActionJobError(
      "HANDLER_NOT_FOUND",
      `no platform action handler is registered for ${envelope.jobType}`,
    );
  }

  const outcome = await runAtomicWorkerSqlEffect({
    envelope,
    scope,
    verification: options.verification,
    unitOfWork: options.unitOfWork,
    assertCurrentAuthority: (transaction, verifiedEnvelope) =>
      options.assertCurrentAuthority(transaction, verifiedEnvelope, scope),
    sqlEffect: (transaction, verifiedEnvelope) =>
      handler({ transaction, scope, envelope: verifiedEnvelope }),
  });

  return {
    ...outcome,
    action: envelope.jobType,
    principalId: envelope.principalId,
    tenantId: envelope.tenantId,
    applicationId: envelope.applicationId,
  };
}
