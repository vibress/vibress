import { createHmac, timingSafeEqual } from "node:crypto";

export class WorkflowExecutionError extends Error {
  readonly code:
    | "DUPLICATE_INBOX_EVENT"
    | "INSTALLATION_MISMATCH"
    | "WEBHOOK_SIGNATURE_INVALID"
    | "WEBHOOK_REPLAY_EXPIRED"
    | "ENTITLEMENT_EXCEEDED"
    | "POISON_EVENT"
    | "STEP_FAILED"
    | "WORKFLOW_FENCE_LOST"
    | "DEAD_LETTER_REPLAY_EXHAUSTED";

  constructor(code: WorkflowExecutionError["code"], message: string) {
    super(message);
    this.name = "WorkflowExecutionError";
    this.code = code;
  }
}

export interface ScopedEventIdentity {
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string;
  readonly eventId: string;
  readonly schemaVersion: number;
}

export interface InboxStore {
  claim(identity: ScopedEventIdentity): Promise<"claimed" | "duplicate">;
  complete?(identity: ScopedEventIdentity): Promise<void>;
  fail?(identity: ScopedEventIdentity, errorMessage: string): Promise<"retryable" | "quarantined">;
  quarantine?(
    identity: ScopedEventIdentity,
    failureCode: string,
    errorMessage: string,
  ): Promise<void>;
}

export class InMemoryInboxStore implements InboxStore {
  private readonly seen = new Set<string>();

  async claim(identity: ScopedEventIdentity): Promise<"claimed" | "duplicate"> {
    const key = [
      identity.installationId,
      identity.applicationId,
      identity.tenantId,
      identity.eventId,
    ].join("\0");
    if (this.seen.has(key)) return "duplicate";
    this.seen.add(key);
    return "claimed";
  }
}

export async function processInboxEvent<T>(
  inbox: InboxStore,
  expectedInstallationId: string,
  identity: ScopedEventIdentity,
  supportedVersions: readonly number[],
  handler: () => Promise<T>,
): Promise<{ readonly status: "processed"; readonly result: T } | { readonly status: "duplicate" }> {
  if (identity.installationId !== expectedInstallationId) {
    throw new WorkflowExecutionError(
      "INSTALLATION_MISMATCH",
      `event installation ${identity.installationId} does not match ${expectedInstallationId}`,
    );
  }
  if (!supportedVersions.includes(identity.schemaVersion)) {
    const message = `unsupported event schema version ${identity.schemaVersion}`;
    if (inbox.quarantine) {
      await inbox.quarantine(identity, "POISON_EVENT", message);
    }
    throw new WorkflowExecutionError("POISON_EVENT", message);
  }
  const claimed = await inbox.claim(identity);
  if (claimed === "duplicate") {
    return { status: "duplicate" };
  }
  try {
    const result = await handler();
    if (inbox.complete) {
      await inbox.complete(identity);
    }
    return { status: "processed", result };
  } catch (err: unknown) {
    if (inbox.fail) {
      const message = err instanceof Error ? err.message : String(err);
      await inbox.fail(identity, message);
    }
    throw err;
  }
}

export interface WorkflowStep<TState> {
  readonly id: string;
  run(state: TState): Promise<TState>;
  compensate?(state: TState): Promise<void>;
}

export interface WorkflowRunResult<TState> {
  readonly status: "completed" | "compensated" | "dead_letter";
  readonly state: TState;
  readonly completedSteps: readonly string[];
  readonly failedStep?: string;
  readonly error?: string;
}

export async function runDurableWorkflow<TState>(
  initialState: TState,
  steps: readonly WorkflowStep<TState>[],
  options: { readonly checkpointedStepIds?: ReadonlySet<string> } = {},
): Promise<WorkflowRunResult<TState>> {
  let state = initialState;
  const completed: WorkflowStep<TState>[] = [];

  for (const step of steps) {
    if (options.checkpointedStepIds?.has(step.id)) {
      completed.push(step);
      continue;
    }
    try {
      state = await step.run(state);
      completed.push(step);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (let i = completed.length - 1; i >= 0; i -= 1) {
        const prev = completed[i]!;
        if (prev.compensate) {
          await prev.compensate(state);
        }
      }
      return {
        status: completed.some((s) => s.compensate) ? "compensated" : "dead_letter",
        state,
        completedSteps: completed.map((s) => s.id),
        failedStep: step.id,
        error: message,
      };
    }
  }

  return {
    status: "completed",
    state,
    completedSteps: completed.map((s) => s.id),
  };
}

export function verifyWebhookSignature(input: {
  readonly payload: string;
  readonly signatureHex: string;
  readonly timestampMs: number;
  readonly nowMs: number;
  readonly secret: string;
  readonly toleranceMs?: number;
}): void {
  const tolerance = input.toleranceMs ?? 300_000;
  if (Math.abs(input.nowMs - input.timestampMs) > tolerance) {
    throw new WorkflowExecutionError("WEBHOOK_REPLAY_EXPIRED", "webhook timestamp outside tolerance");
  }
  const expected = createHmac("sha256", input.secret)
    .update(`${input.timestampMs}.${input.payload}`)
    .digest("hex");
  const actualBuf = Buffer.from(input.signatureHex, "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new WorkflowExecutionError("WEBHOOK_SIGNATURE_INVALID", "invalid webhook signature");
  }
}

export function assertTenantEntitlementQuota(input: {
  readonly tenantId: string;
  readonly metric: string;
  readonly currentUsage: number;
  readonly limit: number;
  readonly requested?: number;
}): void {
  const requested = input.requested ?? 1;
  if (input.currentUsage + requested > input.limit) {
    throw new WorkflowExecutionError(
      "ENTITLEMENT_EXCEEDED",
      `tenant ${input.tenantId} exceeded ${input.metric} quota (${input.currentUsage + requested}/${input.limit})`,
    );
  }
}
