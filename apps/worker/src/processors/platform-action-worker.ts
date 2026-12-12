import {
  Worker,
  QUEUE_NAMES,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
  type PlatformActionQueueJob,
} from "@vibress/queue";
import {
  executePlatformActionJob,
  type PlatformActionExecutorOptions,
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

  async stop(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
  }
}
