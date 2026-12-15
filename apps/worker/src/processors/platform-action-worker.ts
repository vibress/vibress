import {
  Worker,
  QUEUE_NAMES,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
  type PlatformActionQueueJob,
} from "@vibress/queue";
import {
  PlatformMembershipResolver,
  type RegistryQueryable,
} from "@vibress/database";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import {
  TenantUnitOfWork,
  executePlatformActionJob,
  type PlatformActionExecutorOptions,
  type PlatformActionHandler,
  type PlatformActionPrincipalResolver,
  type PlatformActionRecoveryFence,
  type PoolLike,
} from "@vibress/tenancy";
import { tracedProcessor } from "./trace-helper";
import type { RollingUpgradeCompatibilityGuard } from "./rolling-upgrade-guard";

export interface PlatformActionWorkerOptions
  extends PlatformActionExecutorOptions {
  /** BullMQ consumers in this process. Receipts remain the cross-process guard. */
  readonly concurrency?: number;
  /** Optional worker recovery fence checked before executing each job. */
  readonly assertWorkerFence?: () => Promise<void>;
  /** Optional rolling-upgrade compatibility & 0080 rollout-window guard. */
  readonly rollingUpgradeGuard?: RollingUpgradeCompatibilityGuard;
}

/**
 * M02 Track A — real BullMQ consumer for tenant/application-scoped actions.
 *
 * Every delivery goes through executePlatformActionJob, which authenticates
 * the signed envelope, resolves current membership, re-checks authority inside
 * the tenant transaction, claims the durable receipt and commits the SQL effect
 * with it. A duplicate delivery therefore acknowledges without re-running the
 * effect; a crash before COMMIT leaves no receipt and permits a safe retry.
 *
 * Production composition is intentionally separate: the serving deployment
 * must supply the installation-scoped signing secret, principal directory,
 * membership reader, runtime pool and registered handlers. Do not start this
 * worker with an owner/superuser pool or without a transaction-bound authority
 * fence.
 */
export class PlatformActionWorker {
  private worker: Worker<PlatformActionQueueJob> | null = null;

  constructor(private readonly options: PlatformActionWorkerOptions) {}

  async start(): Promise<void> {
    this.worker = new Worker<PlatformActionQueueJob>(
      QUEUE_NAMES.PLATFORM_ACTIONS,
      tracedProcessor("worker.job.platform-action", async (job) => {
        if (this.options.assertWorkerFence) {
          await this.options.assertWorkerFence();
        }
        if (this.options.rollingUpgradeGuard) {
          await this.options.rollingUpgradeGuard.assertDeploymentWindowValid();
          const rawVersion = (job.data as { contractVersion?: unknown } | undefined)?.contractVersion;
          if (typeof rawVersion === "number") {
            this.options.rollingUpgradeGuard.assertJobVersionCompatible(rawVersion);
          }
        }
        await executePlatformActionJob(job.data, this.options);
      }),
      {
        connection: getBullMqRedisConnection(),
        ...getQueueIsolationOptions(),
        concurrency: this.options.concurrency ?? 2,
      },
    );
    this.worker.on("failed", (job, error) => {
      // Never log payloads, signatures or principal identifiers.
      console.error(
        `[PlatformActionWorker] Job ${job?.id ?? "unknown"} failed:`,
        error instanceof Error ? error.message : "unknown error",
      );
    });
  }

  isRunning(): boolean {
    return this.worker !== null;
  }

  isReady(): boolean {
    return this.isRunning();
  }

  async stop(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
  }
}

interface PrincipalMembershipRow {
  readonly tenant_id: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
}

function createDatabasePrincipalResolver(
  reader: RegistryQueryable,
): PlatformActionPrincipalResolver {
  return {
    async resolve({ applicationId, principalId }): Promise<VerifiedPrincipal | null> {
      const res = await reader.query<PrincipalMembershipRow>(
        `SELECT tenant_id, roles, permissions
           FROM platform_memberships
          WHERE application_id = $1 AND principal_id = $2 AND active = true`,
        [applicationId, principalId],
      );
      if (res.rows.length === 0) {
        return null;
      }
      const tenantIds = new Set<string>();
      const roles = new Set<string>();
      const permissions = new Set<string>();
      for (const row of res.rows) {
        tenantIds.add(row.tenant_id);
        for (const r of row.roles ?? []) roles.add(r);
        for (const p of row.permissions ?? []) permissions.add(p);
      }
      return Object.freeze({
        id: asPrincipalId(principalId),
        kind: "staff" as const,
        applicationId: asApplicationId(applicationId),
        tenantIds: Object.freeze([...tenantIds].map(asTenantId)),
        roles: Object.freeze([...roles]),
        permissions: Object.freeze([...permissions]),
      });
    },
  };
}

export interface CreatePlatformActionWorkerFromEnvOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly pool: PoolLike & RegistryQueryable;
  readonly membershipReader?: RegistryQueryable;
  readonly recoveryFence: PlatformActionRecoveryFence;
  readonly rollingUpgradeGuard?: RollingUpgradeCompatibilityGuard;
  readonly handlers?: Readonly<Record<string, PlatformActionHandler>>;
  readonly expectedDatabaseRole?: string;
}

/**
 * Composes a production `PlatformActionWorker` from environment configuration.
 *
 * Returns `null` when `PLATFORM_ACTION_SIGNING_SECRET` is unset so standard
 * self-hosted and Stripe-free deployments boot cleanly without extra mandatory
 * environment variables. Fails closed if `PLATFORM_ACTION_SIGNING_SECRET` is
 * set without explicit `PLATFORM_APPLICATION_ID` and `PLATFORM_INSTALLATION_ID`.
 */
export function createPlatformActionWorkerFromEnv(
  options: CreatePlatformActionWorkerFromEnvOptions,
): PlatformActionWorker | null {
  const env = options.env ?? process.env;
  const signingSecret = env.PLATFORM_ACTION_SIGNING_SECRET?.trim();
  if (!signingSecret) {
    return null;
  }

  const applicationId = env.PLATFORM_APPLICATION_ID?.trim();
  const installationId = env.PLATFORM_INSTALLATION_ID?.trim();
  if (!applicationId || !installationId) {
    throw new Error(
      "PLATFORM_ACTION_WORKER_MISCONFIGURED: PLATFORM_APPLICATION_ID and PLATFORM_INSTALLATION_ID are required when PLATFORM_ACTION_SIGNING_SECRET is set",
    );
  }

  const policyVersion = env.PLATFORM_POLICY_VERSION?.trim() || "v1";
  const concurrency = Math.max(
    1,
    Number.parseInt(env.PLATFORM_ACTION_WORKER_CONCURRENCY ?? "2", 10) || 2,
  );
  const expectedDatabaseRole =
    options.expectedDatabaseRole ?? env.PLATFORM_RUNTIME_DB_ROLE?.trim();
  const membershipReader = options.membershipReader ?? options.pool;
  const memberships = new PlatformMembershipResolver(membershipReader);
  const principals = createDatabasePrincipalResolver(membershipReader);
  const unitOfWork = new TenantUnitOfWork(options.pool, {
    installationId: asInstallationId(installationId),
    ...(expectedDatabaseRole ? { expectedDatabaseRole } : {}),
  });

  return new PlatformActionWorker({
    verification: {
      secret: signingSecret,
      expectedApplicationId: applicationId,
      expectedInstallationId: installationId,
      get now() {
        return Date.now();
      },
    },
    principals,
    memberships,
    unitOfWork,
    handlers: options.handlers ?? {},
    policyVersion,
    installationId,
    concurrency,
    recoveryFence: options.recoveryFence,
    assertWorkerFence: () => options.recoveryFence.assertWritable(),
    ...(options.rollingUpgradeGuard
      ? { rollingUpgradeGuard: options.rollingUpgradeGuard }
      : {}),
    assertCurrentAuthority: async (_transaction, _envelope, scope) => {
      const current = await memberships.resolve(
        scope.principal.id,
        scope.applicationId,
        scope.tenantId,
      );
      if (!current || !current.active) {
        throw new Error(
          "PLATFORM_ACTION_AUTHORITY_REVOKED: principal membership is inactive or missing",
        );
      }
    },
  });
}
