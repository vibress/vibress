import type { VerifiedDeploymentIdentity } from "@vibress/database";

export type RollingUpgradeCompatibilityErrorCode =
  | "ROLLING_UPGRADE_JOB_VERSION_UNSUPPORTED"
  | "ROLLING_UPGRADE_WINDOW_EXPIRED"
  | "ROLLING_UPGRADE_VERIFICATION_FAILED";

export class RollingUpgradeCompatibilityError extends Error {
  readonly code: RollingUpgradeCompatibilityErrorCode;

  constructor(
    code: RollingUpgradeCompatibilityErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RollingUpgradeCompatibilityError";
    this.code = code;
  }
}

export interface RollingUpgradeCompatibilityGuardOptions {
  /** Binary contract version supported by this worker replica (e.g., 1 or 2). */
  readonly workerContractVersion: number;
  /** Minimum compatible job contract version accepted by this worker (default 1). */
  readonly minSupportedJobVersion?: number;
  /**
   * Optional verifier callback invoking `verifyDeploymentIdentity` or
   * `verifyRuntimeDeploymentIdentity`. When provided, this guard fails closed
   * if the deployment identity or active `0080` rollout window expires or fails.
   */
  readonly verifyDeployment?: () => Promise<VerifiedDeploymentIdentity>;
  /** TTL in ms for caching a positive deployment verification (default 15_000, max 60_000). */
  readonly cacheTtlMs?: number;
  /** Injectable clock for deterministic testing. */
  readonly now?: () => number;
}

/**
 * Runtime compatibility and deployment-window guard for mixed-version Worker
 * replicas during rolling upgrades (M03-E11 / M08-E12).
 *
 * - Enforces strict forward/backward job contract compatibility so a V1 worker
 *   never mutates state for a V2+ job contract.
 * - Periodically re-verifies the deployment identity / `0080` rollout window
 *   and fails closed immediately when a rollout window expires or closes.
 */
export class RollingUpgradeCompatibilityGuard {
  readonly #workerVersion: number;
  readonly #minJobVersion: number;
  readonly #verifyDeployment: (() => Promise<VerifiedDeploymentIdentity>) | undefined;
  readonly #cacheTtlMs: number;
  readonly #now: () => number;
  #cachedIdentity: VerifiedDeploymentIdentity | null = null;
  #cachedAtMs = 0;

  constructor(options: RollingUpgradeCompatibilityGuardOptions) {
    if (!Number.isInteger(options.workerContractVersion) || options.workerContractVersion < 1) {
      throw new RollingUpgradeCompatibilityError(
        "ROLLING_UPGRADE_JOB_VERSION_UNSUPPORTED",
        "workerContractVersion must be a positive integer",
      );
    }
    const minJob = options.minSupportedJobVersion ?? 1;
    if (!Number.isInteger(minJob) || minJob < 1 || minJob > options.workerContractVersion) {
      throw new RollingUpgradeCompatibilityError(
        "ROLLING_UPGRADE_JOB_VERSION_UNSUPPORTED",
        "minSupportedJobVersion must be between 1 and workerContractVersion",
      );
    }
    const ttl = options.cacheTtlMs ?? 15_000;
    if (!Number.isFinite(ttl) || ttl < 0 || ttl > 60_000) {
      throw new RollingUpgradeCompatibilityError(
        "ROLLING_UPGRADE_VERIFICATION_FAILED",
        "cacheTtlMs must be between 0 and 60000",
      );
    }
    this.#workerVersion = options.workerContractVersion;
    this.#minJobVersion = minJob;
    this.#verifyDeployment = options.verifyDeployment;
    this.#cacheTtlMs = ttl;
    this.#now = options.now ?? (() => Date.now());
  }

  /**
   * Validates that an incoming job contract version is safe for this worker
   * replica to execute. Fails closed for newer or invalid contract versions.
   */
  assertJobVersionCompatible(jobContractVersion: number): void {
    if (
      !Number.isInteger(jobContractVersion) ||
      jobContractVersion < this.#minJobVersion ||
      jobContractVersion > this.#workerVersion
    ) {
      throw new RollingUpgradeCompatibilityError(
        "ROLLING_UPGRADE_JOB_VERSION_UNSUPPORTED",
        `Worker contract v${this.#workerVersion} refuses job contract v${String(jobContractVersion)} (supported: v${this.#minJobVersion}..v${this.#workerVersion})`,
      );
    }
  }

  /**
   * Re-verifies deployment identity and any active `0080` rolling rollout
   * window. Fails closed if the rollout window has expired or verification fails.
   */
  async assertDeploymentWindowValid(): Promise<VerifiedDeploymentIdentity | null> {
    if (!this.#verifyDeployment) {
      return null;
    }
    const nowMs = this.#now();
    if (this.#cachedIdentity && nowMs - this.#cachedAtMs < this.#cacheTtlMs) {
      this.#assertRolloutWindowNotExpired(this.#cachedIdentity, nowMs);
      return this.#cachedIdentity;
    }

    let identity: VerifiedDeploymentIdentity;
    try {
      identity = await this.#verifyDeployment();
    } catch (error) {
      this.#cachedIdentity = null;
      this.#cachedAtMs = 0;
      throw new RollingUpgradeCompatibilityError(
        "ROLLING_UPGRADE_VERIFICATION_FAILED",
        "Deployment identity or rolling rollout window verification failed",
        { cause: error },
      );
    }

    this.#assertRolloutWindowNotExpired(identity, nowMs);
    this.#cachedIdentity = identity;
    this.#cachedAtMs = nowMs;
    return identity;
  }

  invalidateCache(): void {
    this.#cachedIdentity = null;
    this.#cachedAtMs = 0;
  }

  #assertRolloutWindowNotExpired(
    identity: VerifiedDeploymentIdentity,
    nowMs: number,
  ): void {
    const window = identity.rolloutWindow;
    if (!window) return;
    if (window.state !== "rolling") {
      this.#cachedIdentity = null;
      this.#cachedAtMs = 0;
      throw new RollingUpgradeCompatibilityError(
        "ROLLING_UPGRADE_WINDOW_EXPIRED",
        `Rollout window '${window.id}' is not rolling (state=${window.state})`,
      );
    }
    const expiresAtMs =
      window.expiresAt instanceof Date
        ? window.expiresAt.getTime()
        : Date.parse(String(window.expiresAt));
    if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
      this.#cachedIdentity = null;
      this.#cachedAtMs = 0;
      throw new RollingUpgradeCompatibilityError(
        "ROLLING_UPGRADE_WINDOW_EXPIRED",
        `Rollout window '${window.id}' has expired`,
      );
    }
  }
}
