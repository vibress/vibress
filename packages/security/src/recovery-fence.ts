import type {
  ObjectStoreRecoveryAuthority,
  RecoveryProtocolState,
} from "./recovery-authority";

export interface RecoveryFenceStatus {
  readonly writable: boolean;
  readonly reason: string;
  readonly protocolState?: RecoveryProtocolState;
  readonly activeEpoch?: string;
  readonly checkedAt: number;
}

export interface RecoveryFenceChecker {
  check(): Promise<RecoveryFenceStatus>;
  assertWritable(): Promise<void>;
}

export class RecoveryFenceError extends Error {
  readonly code: "RECOVERY_FENCED" | "RECOVERY_AUTHORITY_UNAVAILABLE";
  readonly status: RecoveryFenceStatus;

  constructor(
    code: "RECOVERY_FENCED" | "RECOVERY_AUTHORITY_UNAVAILABLE",
    message: string,
    status: RecoveryFenceStatus,
  ) {
    super(message);
    this.name = "RecoveryFenceError";
    this.code = code;
    this.status = status;
  }
}

export interface ObjectStoreRecoveryFenceOptions {
  /** Optional pinned active epoch required for writes/jobs to proceed. */
  readonly expectedEpoch?: string;
  /**
   * Optional short cache TTL in ms for high-frequency HTTP/worker checks.
   * Defaults to 0 (always performs a live authority read).
   */
  readonly cacheTtlMs?: number;
}

/**
 * Fail-closed serving and worker fence backed by the external
 * ObjectStoreRecoveryAuthority (never weakens 0071 PostgreSQL revocations).
 */
export class ObjectStoreRecoveryFence implements RecoveryFenceChecker {
  private cached: RecoveryFenceStatus | null = null;

  constructor(
    private readonly authority: Pick<ObjectStoreRecoveryAuthority, "recoveryState">,
    private readonly options: ObjectStoreRecoveryFenceOptions = {},
  ) {}

  async check(): Promise<RecoveryFenceStatus> {
    const now = Date.now();
    const cacheTtlMs = this.options.cacheTtlMs ?? 0;
    if (
      cacheTtlMs > 0 &&
      this.cached &&
      this.cached.writable &&
      now - this.cached.checkedAt < cacheTtlMs
    ) {
      return this.cached;
    }

    try {
      const state = await this.authority.recoveryState();
      if (state.revoked) {
        return this.record({
          writable: false,
          reason: "AUTHORITY_REVOKED",
          protocolState: state.state,
          activeEpoch: state.activeEpoch,
          checkedAt: now,
        });
      }
      if (state.state !== "ACTIVE") {
        return this.record({
          writable: false,
          reason: `PROTOCOL_${state.state}`,
          protocolState: state.state,
          activeEpoch: state.activeEpoch,
          checkedAt: now,
        });
      }
      if (
        this.options.expectedEpoch &&
        state.activeEpoch !== this.options.expectedEpoch
      ) {
        return this.record({
          writable: false,
          reason: "EPOCH_MISMATCH",
          protocolState: state.state,
          activeEpoch: state.activeEpoch,
          checkedAt: now,
        });
      }
      return this.record({
        writable: true,
        reason: "ACTIVE",
        protocolState: state.state,
        activeEpoch: state.activeEpoch,
        checkedAt: now,
      });
    } catch {
      return this.record({
        writable: false,
        reason: "AUTHORITY_UNAVAILABLE",
        checkedAt: now,
      });
    }
  }

  async assertWritable(): Promise<void> {
    const status = await this.check();
    if (!status.writable) {
      const code =
        status.reason === "AUTHORITY_UNAVAILABLE"
          ? "RECOVERY_AUTHORITY_UNAVAILABLE"
          : "RECOVERY_FENCED";
      throw new RecoveryFenceError(
        code,
        `Recovery fence blocked write/execution (${status.reason})`,
        status,
      );
    }
  }

  private record(status: RecoveryFenceStatus): RecoveryFenceStatus {
    this.cached = status;
    return status;
  }
}

export function createStaticRecoveryFence(
  writable: boolean,
  reason: string,
  protocolState?: RecoveryProtocolState,
): RecoveryFenceChecker {
  return {
    async check(): Promise<RecoveryFenceStatus> {
      return {
        writable,
        reason,
        ...(protocolState ? { protocolState } : {}),
        checkedAt: Date.now(),
      };
    },
    async assertWritable(): Promise<void> {
      if (!writable) {
        const status: RecoveryFenceStatus = {
          writable: false,
          reason,
          ...(protocolState ? { protocolState } : {}),
          checkedAt: Date.now(),
        };
        throw new RecoveryFenceError(
          reason === "AUTHORITY_UNAVAILABLE"
            ? "RECOVERY_AUTHORITY_UNAVAILABLE"
            : "RECOVERY_FENCED",
          `Recovery fence blocked write/execution (${reason})`,
          status,
        );
      }
    },
  };
}

/**
 * Resolves a runtime recovery fence from environment configuration.
 * - When VIBRESS_REQUIRE_RECOVERY_FENCE=1 is set without an authority, fails closed.
 * - In disposable/test runs (`NODE_ENV=test` or `VIBRESS_DISPOSABLE_ONLY=true`),
 *   `VIBRESS_DISPOSABLE_RECOVERY_STATE` can simulate fence states for drills.
 */
export function createRecoveryFenceFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  authority?: Pick<ObjectStoreRecoveryAuthority, "recoveryState">,
  options: ObjectStoreRecoveryFenceOptions = {},
): RecoveryFenceChecker {
  if (authority) {
    return new ObjectStoreRecoveryFence(authority, options);
  }

  const disposableState = env.VIBRESS_DISPOSABLE_RECOVERY_STATE?.trim();
  const isDisposableEnv =
    env.NODE_ENV === "test" || env.VIBRESS_DISPOSABLE_ONLY === "true";
  if (disposableState) {
    if (!isDisposableEnv) {
      return createStaticRecoveryFence(false, "AUTHORITY_UNAVAILABLE");
    }
    if (disposableState === "ACTIVE") {
      return createStaticRecoveryFence(true, "ACTIVE", "ACTIVE");
    }
    if (
      disposableState === "RECOVERY_PENDING" ||
      disposableState === "REPAIR_PREPARED" ||
      disposableState === "COMMIT_RECONCILIATION" ||
      disposableState === "FENCED"
    ) {
      return createStaticRecoveryFence(
        false,
        `PROTOCOL_${disposableState}`,
        disposableState,
      );
    }
    return createStaticRecoveryFence(false, "AUTHORITY_UNAVAILABLE");
  }

  if (env.VIBRESS_REQUIRE_RECOVERY_FENCE === "1") {
    return createStaticRecoveryFence(false, "AUTHORITY_UNAVAILABLE");
  }

  return createStaticRecoveryFence(true, "NOT_CONFIGURED");
}
