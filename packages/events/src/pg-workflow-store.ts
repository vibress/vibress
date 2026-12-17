import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  WorkflowExecutionError,
  runDurableWorkflow,
  type InboxStore,
  type ScopedEventIdentity,
  type WorkflowRunResult,
  type WorkflowStep,
} from "./durable-workflow";

export interface ScopedStoreContext {
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string;
}

async function withScopedClient<T>(
  pool: Pool,
  scope: ScopedStoreContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('vibress.installation_id', $1, true),
              set_config('vibress.application_id', $2, true),
              set_config('vibress.tenant_id', $3, true)`,
      [scope.installationId, scope.applicationId, scope.tenantId],
    );
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface PgInboxStoreOptions {
  readonly leaseOwner?: string;
  readonly leaseMs?: number;
  readonly maxAttempts?: number;
}

/**
 * M06 — PostgreSQL-backed transactional inbox deduplication store
 * using platform_inbox_events with RLS scoping, lease reclaim on handler
 * crash, and poison-event quarantine to platform_event_dead_letters.
 */
export class PgInboxStore implements InboxStore {
  private readonly leaseOwner: string;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;

  constructor(
    private readonly pool: Pool,
    options: PgInboxStoreOptions = {},
  ) {
    this.leaseOwner = options.leaseOwner ?? `inbox-${process.pid}`;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 5;
  }

  async claim(identity: ScopedEventIdentity): Promise<"claimed" | "duplicate"> {
    return withScopedClient(this.pool, identity, async (client) => {
      const res = await client.query<{ event_id: string }>(
        `INSERT INTO platform_inbox_events
           (installation_id, application_id, tenant_id, event_id, schema_version,
            status, attempt_count, lease_owner, lease_until)
         VALUES ($1, $2, $3, $4, $5, 'processing', 1, $6, now() + ($7 * interval '1 millisecond'))
         ON CONFLICT (installation_id, application_id, tenant_id, event_id)
         DO UPDATE
           SET status = 'processing',
               attempt_count = platform_inbox_events.attempt_count + 1,
               lease_owner = EXCLUDED.lease_owner,
               lease_until = EXCLUDED.lease_until,
               last_error = NULL
         WHERE platform_inbox_events.status = 'processing'
           AND (platform_inbox_events.lease_until IS NULL OR platform_inbox_events.lease_until <= now())
         RETURNING event_id`,
        [
          identity.installationId,
          identity.applicationId,
          identity.tenantId,
          identity.eventId,
          identity.schemaVersion,
          this.leaseOwner,
          this.leaseMs,
        ],
      );
      return res.rows.length === 1 ? "claimed" : "duplicate";
    });
  }

  async complete(identity: ScopedEventIdentity): Promise<void> {
    await withScopedClient(this.pool, identity, async (client) => {
      await client.query(
        `UPDATE platform_inbox_events
            SET status = 'processed',
                lease_until = NULL,
                last_error = NULL
          WHERE installation_id = $1
            AND application_id = $2
            AND tenant_id = $3
            AND event_id = $4`,
        [
          identity.installationId,
          identity.applicationId,
          identity.tenantId,
          identity.eventId,
        ],
      );
    });
  }

  async fail(
    identity: ScopedEventIdentity,
    errorMessage: string,
  ): Promise<"retryable" | "quarantined"> {
    return withScopedClient(this.pool, identity, async (client) => {
      const updated = await client.query<{ attempt_count: number }>(
        `UPDATE platform_inbox_events
            SET last_error = $5,
                lease_until = NULL
          WHERE installation_id = $1
            AND application_id = $2
            AND tenant_id = $3
            AND event_id = $4
          RETURNING attempt_count`,
        [
          identity.installationId,
          identity.applicationId,
          identity.tenantId,
          identity.eventId,
          errorMessage,
        ],
      );
      const attempts = updated.rows[0]?.attempt_count ?? 1;
      if (attempts >= this.maxAttempts) {
        await this.quarantineWithClient(
          client,
          identity,
          "STEP_FAILED",
          errorMessage,
          attempts,
        );
        return "quarantined";
      }
      return "retryable";
    });
  }

  async quarantine(
    identity: ScopedEventIdentity,
    failureCode: string,
    errorMessage: string,
  ): Promise<void> {
    await withScopedClient(this.pool, identity, async (client) => {
      await this.quarantineWithClient(client, identity, failureCode, errorMessage, 1);
    });
  }

  private async quarantineWithClient(
    client: PoolClient,
    identity: ScopedEventIdentity,
    failureCode: string,
    errorMessage: string,
    attemptCount: number,
  ): Promise<void> {
    await client.query(
      `INSERT INTO platform_inbox_events
         (installation_id, application_id, tenant_id, event_id, schema_version,
          status, attempt_count, last_error, quarantined_at)
       VALUES ($1, $2, $3, $4, $5, 'dead_letter', $6, $7, now())
       ON CONFLICT (installation_id, application_id, tenant_id, event_id)
       DO UPDATE
         SET status = 'dead_letter',
             last_error = EXCLUDED.last_error,
             quarantined_at = now(),
             lease_until = NULL`,
      [
        identity.installationId,
        identity.applicationId,
        identity.tenantId,
        identity.eventId,
        identity.schemaVersion,
        attemptCount,
        errorMessage,
      ],
    );

    await client.query(
      `INSERT INTO platform_event_dead_letters
         (id, source_kind, installation_id, application_id, tenant_id,
          event_id, event_type, schema_version, envelope_json,
          failure_code, error_message, attempt_count)
       VALUES ($1, 'inbox', $2, $3, $4, $5, 'platform.inbox.event', $6, $7::jsonb, $8, $9, $10)
       ON CONFLICT (source_kind, installation_id, application_id, tenant_id, event_id)
       DO UPDATE
         SET failure_code = EXCLUDED.failure_code,
             error_message = EXCLUDED.error_message,
             attempt_count = GREATEST(platform_event_dead_letters.attempt_count, EXCLUDED.attempt_count),
             quarantined_at = now()`,
      [
        randomUUID(),
        identity.installationId,
        identity.applicationId,
        identity.tenantId,
        identity.eventId,
        identity.schemaVersion,
        JSON.stringify(identity),
        failureCode,
        errorMessage,
        attemptCount,
      ],
    );
  }
}

export interface PersistedWorkflowOptions {
  readonly leaseOwner?: string;
  readonly leaseMs?: number;
  readonly expectedFenceEpoch?: number;
  readonly assertWorkerFence?: () => Promise<void>;
  readonly runner?: typeof runDurableWorkflow;
}

export interface WorkflowRunRecord {
  readonly id: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string;
  readonly workflowName: string;
  readonly status: string;
  readonly state: unknown;
  readonly completedSteps: readonly string[];
  readonly failedStep: string | null;
  readonly errorMessage: string | null;
  readonly fenceEpoch: number;
  readonly leaseOwner: string | null;
  readonly leaseUntil: string | null;
  readonly attemptCount: number;
  readonly updatedAt: string;
}

export interface ListWorkflowRunsOptions {
  readonly status?: string;
  readonly workflowName?: string;
  readonly limit?: number;
}

interface WorkflowRunRow {
  id: string;
  installation_id: string;
  application_id: string;
  tenant_id: string;
  workflow_name: string;
  status: string;
  state_json: unknown;
  completed_steps: string[] | null;
  failed_step: string | null;
  error_message: string | null;
  fence_epoch: number;
  lease_owner: string | null;
  lease_until: Date | string | null;
  attempt_count: number;
  updated_at: Date | string;
}

function mapWorkflowRunRow(row: WorkflowRunRow): WorkflowRunRecord {
  return {
    id: row.id,
    installationId: row.installation_id,
    applicationId: row.application_id,
    tenantId: row.tenant_id,
    workflowName: row.workflow_name,
    status: row.status,
    state: row.state_json,
    completedSteps: Array.isArray(row.completed_steps) ? [...row.completed_steps] : [],
    failedStep: row.failed_step,
    errorMessage: row.error_message,
    fenceEpoch: row.fence_epoch,
    leaseOwner: row.lease_owner,
    leaseUntil:
      row.lease_until instanceof Date
        ? row.lease_until.toISOString()
        : row.lease_until,
    attemptCount: row.attempt_count,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

/**
 * M06 — PostgreSQL-backed durable workflow store with strict RLS scoping
 * for listing, inspecting, and executing/resuming persisted workflow runs.
 */
export class PgWorkflowStore {
  constructor(
    private readonly pool: Pool,
    private readonly defaultOptions: PersistedWorkflowOptions = {},
  ) {}

  async listRuns(
    scope: ScopedStoreContext,
    options: ListWorkflowRunsOptions = {},
  ): Promise<WorkflowRunRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    return withScopedClient(this.pool, scope, async (client) => {
      const clauses = [
        "installation_id = $1",
        "application_id = $2",
        "tenant_id = $3",
      ];
      const params: unknown[] = [
        scope.installationId,
        scope.applicationId,
        scope.tenantId,
      ];
      if (options.status) {
        params.push(options.status);
        clauses.push(`status = $${params.length}`);
      }
      if (options.workflowName) {
        params.push(options.workflowName);
        clauses.push(`workflow_name = $${params.length}`);
      }
      params.push(limit);
      const res = await client.query<WorkflowRunRow>(
        `SELECT id,
                installation_id,
                application_id,
                tenant_id,
                workflow_name,
                status,
                state_json,
                completed_steps,
                failed_step,
                error_message,
                fence_epoch,
                lease_owner,
                lease_until,
                attempt_count,
                updated_at
           FROM platform_workflow_runs
          WHERE ${clauses.join(" AND ")}
          ORDER BY updated_at DESC, id DESC
          LIMIT $${params.length}`,
        params,
      );
      return res.rows.map(mapWorkflowRunRow);
    });
  }

  async getRun(
    scope: ScopedStoreContext,
    runId: string,
  ): Promise<WorkflowRunRecord | null> {
    return withScopedClient(this.pool, scope, async (client) => {
      const res = await client.query<WorkflowRunRow>(
        `SELECT id,
                installation_id,
                application_id,
                tenant_id,
                workflow_name,
                status,
                state_json,
                completed_steps,
                failed_step,
                error_message,
                fence_epoch,
                lease_owner,
                lease_until,
                attempt_count,
                updated_at
           FROM platform_workflow_runs
          WHERE id = $1
            AND installation_id = $2
            AND application_id = $3
            AND tenant_id = $4
          LIMIT 1`,
        [runId, scope.installationId, scope.applicationId, scope.tenantId],
      );
      const row = res.rows[0];
      return row ? mapWorkflowRunRow(row) : null;
    });
  }

  async executeRun<TState>(
    identity: {
      readonly runId: string;
      readonly installationId: string;
      readonly applicationId: string;
      readonly tenantId: string;
      readonly workflowName: string;
    },
    initialState: TState,
    steps: readonly WorkflowStep<TState>[],
    options: PersistedWorkflowOptions = {},
  ): Promise<WorkflowRunResult<TState>> {
    return runPersistedWorkflow(this.pool, identity, initialState, steps, {
      ...this.defaultOptions,
      ...options,
    });
  }
}

/**
 * M06 — PostgreSQL-persisted durable workflow runner with RLS scoping,
 * lease + fence_epoch fencing, checkpoint recovery across process restarts,
 * and compensation/replay support on failure.
 */
export async function runPersistedWorkflow<TState>(
  pool: Pool,
  identity: {
    readonly runId: string;
    readonly installationId: string;
    readonly applicationId: string;
    readonly tenantId: string;
    readonly workflowName: string;
  },
  initialState: TState,
  steps: readonly WorkflowStep<TState>[],
  options: PersistedWorkflowOptions = {},
): Promise<WorkflowRunResult<TState>> {
  const leaseOwner = options.leaseOwner ?? `workflow-${process.pid}`;
  const leaseMs = options.leaseMs ?? 30_000;

  const acquired = await withScopedClient(pool, identity, async (client) => {
    const existing = await client.query<{
      status: string;
      completed_steps: string[];
      state_json: TState;
      fence_epoch: number;
      lease_owner: string | null;
      lease_active: boolean;
    }>(
      `SELECT status,
              completed_steps,
              state_json,
              fence_epoch,
              lease_owner,
              (lease_until IS NOT NULL AND lease_until > now()) AS lease_active
         FROM platform_workflow_runs
        WHERE id = $1
          AND installation_id = $2
          AND application_id = $3
          AND tenant_id = $4
        FOR UPDATE`,
      [identity.runId, identity.installationId, identity.applicationId, identity.tenantId],
    );

    const row = existing.rows[0];
    if (row) {
      if (
        options.expectedFenceEpoch !== undefined &&
        row.fence_epoch !== options.expectedFenceEpoch
      ) {
        throw new WorkflowExecutionError(
          "WORKFLOW_FENCE_LOST",
          `workflow ${identity.runId} fence_epoch ${row.fence_epoch} != expected ${options.expectedFenceEpoch}`,
        );
      }
      if (row.lease_active && row.lease_owner && row.lease_owner !== leaseOwner) {
        throw new WorkflowExecutionError(
          "WORKFLOW_FENCE_LOST",
          `workflow ${identity.runId} lease held by ${row.lease_owner}`,
        );
      }

      const resetForReplay = row.status === "COMPENSATED";
      const nextEpoch = row.fence_epoch + 1;
      const nextCompleted = resetForReplay ? [] : row.completed_steps;
      const nextState = resetForReplay ? initialState : row.state_json;

      await client.query(
        `UPDATE platform_workflow_runs
            SET status = 'RUNNING',
                state_json = $5::jsonb,
                completed_steps = $6::jsonb,
                failed_step = NULL,
                error_message = NULL,
                fence_epoch = $7,
                lease_owner = $8,
                lease_until = now() + ($9 * interval '1 millisecond'),
                attempt_count = attempt_count + 1,
                updated_at = now()
          WHERE id = $1
            AND installation_id = $2
            AND application_id = $3
            AND tenant_id = $4`,
        [
          identity.runId,
          identity.installationId,
          identity.applicationId,
          identity.tenantId,
          JSON.stringify(nextState),
          JSON.stringify(nextCompleted),
          nextEpoch,
          leaseOwner,
          leaseMs,
        ],
      );

      return {
        fenceEpoch: nextEpoch,
        completedSteps: nextCompleted,
        startState: nextState,
      };
    }

    const initialEpoch = options.expectedFenceEpoch ?? 1;
    await client.query(
      `INSERT INTO platform_workflow_runs
         (id, installation_id, application_id, tenant_id, workflow_name, status,
          state_json, completed_steps, fence_epoch, lease_owner, lease_until, attempt_count)
       VALUES ($1, $2, $3, $4, $5, 'RUNNING', $6::jsonb, '[]'::jsonb, $7, $8,
               now() + ($9 * interval '1 millisecond'), 1)`,
      [
        identity.runId,
        identity.installationId,
        identity.applicationId,
        identity.tenantId,
        identity.workflowName,
        JSON.stringify(initialState),
        initialEpoch,
        leaseOwner,
        leaseMs,
      ],
    );

    return {
      fenceEpoch: initialEpoch,
      completedSteps: [] as string[],
      startState: initialState,
    };
  });

  const checkpointed = new Set<string>(acquired.completedSteps);

  const instrumentedSteps: WorkflowStep<TState>[] = steps.map((step) => ({
    id: step.id,
    ...(step.compensate ? { compensate: step.compensate } : {}),
    run: async (s) => {
      if (options.assertWorkerFence) {
        await options.assertWorkerFence();
      }
      const next = await step.run(s);
      checkpointed.add(step.id);
      await withScopedClient(pool, identity, async (client) => {
        const res = await client.query(
          `UPDATE platform_workflow_runs
              SET state_json = $6::jsonb,
                  completed_steps = $7::jsonb,
                  lease_until = now() + ($8 * interval '1 millisecond'),
                  updated_at = now()
            WHERE id = $1
              AND installation_id = $2
              AND application_id = $3
              AND tenant_id = $4
              AND fence_epoch = $5`,
          [
            identity.runId,
            identity.installationId,
            identity.applicationId,
            identity.tenantId,
            acquired.fenceEpoch,
            JSON.stringify(next),
            JSON.stringify([...checkpointed]),
            leaseMs,
          ],
        );
        if (res.rowCount !== 1) {
          throw new WorkflowExecutionError(
            "WORKFLOW_FENCE_LOST",
            `workflow ${identity.runId} lost fence_epoch ${acquired.fenceEpoch}`,
          );
        }
      });
      return next;
    },
  }));

  const workflowRunner = options.runner ?? runDurableWorkflow;
  const result = await workflowRunner(acquired.startState, instrumentedSteps, {
    checkpointedStepIds: new Set(acquired.completedSteps),
  });

  if (options.assertWorkerFence) {
    await options.assertWorkerFence();
  }

  await withScopedClient(pool, identity, async (client) => {
    const res = await client.query(
      `UPDATE platform_workflow_runs
          SET status = $6,
              state_json = $7::jsonb,
              completed_steps = $8::jsonb,
              failed_step = $9,
              error_message = $10,
              lease_until = NULL,
              updated_at = now()
        WHERE id = $1
          AND installation_id = $2
          AND application_id = $3
          AND tenant_id = $4
          AND fence_epoch = $5`,
      [
        identity.runId,
        identity.installationId,
        identity.applicationId,
        identity.tenantId,
        acquired.fenceEpoch,
        result.status.toUpperCase(),
        JSON.stringify(result.state),
        JSON.stringify(result.completedSteps),
        result.failedStep ?? null,
        result.error ?? null,
      ],
    );
    if (res.rowCount !== 1) {
      throw new WorkflowExecutionError(
        "WORKFLOW_FENCE_LOST",
        `workflow ${identity.runId} lost fence_epoch ${acquired.fenceEpoch} on completion`,
      );
    }
  });

  return result;
}

export async function replayDeadLetter(
  pool: Pool,
  scope: ScopedStoreContext,
  input: {
    readonly sourceKind: "outbox" | "inbox" | "workflow" | "webhook";
    readonly eventId: string;
    readonly replayedBy: string;
    readonly maxReplays?: number;
  },
): Promise<{ readonly replayCount: number }> {
  const maxReplays = input.maxReplays ?? 3;
  return withScopedClient(pool, scope, async (client) => {
    const existing = await client.query<{ id: string; replay_count: number }>(
      `SELECT id, replay_count
         FROM platform_event_dead_letters
        WHERE source_kind = $1
          AND installation_id = $2
          AND application_id = $3
          AND tenant_id = $4
          AND event_id = $5
        FOR UPDATE`,
      [
        input.sourceKind,
        scope.installationId,
        scope.applicationId,
        scope.tenantId,
        input.eventId,
      ],
    );
    const row = existing.rows[0];
    if (!row) {
      throw new Error(
        `Dead letter not found for ${input.sourceKind}:${input.eventId}`,
      );
    }
    if (row.replay_count >= maxReplays) {
      throw new WorkflowExecutionError(
        "DEAD_LETTER_REPLAY_EXHAUSTED",
        `dead letter ${input.eventId} exceeded max replays (${maxReplays})`,
      );
    }

    const nextReplayCount = row.replay_count + 1;
    await client.query(
      `UPDATE platform_event_dead_letters
          SET replay_count = $2,
              replayed_at = now(),
              replayed_by = $3
        WHERE id = $1`,
      [row.id, nextReplayCount, input.replayedBy],
    );

    if (input.sourceKind === "inbox") {
      await client.query(
        `UPDATE platform_inbox_events
            SET status = 'processing',
                lease_until = NULL,
                quarantined_at = NULL,
                attempt_count = 0,
                last_error = NULL
          WHERE installation_id = $1
            AND application_id = $2
            AND tenant_id = $3
            AND event_id = $4`,
        [scope.installationId, scope.applicationId, scope.tenantId, input.eventId],
      );
    } else if (input.sourceKind === "outbox") {
      await client.query(
        `UPDATE outbox_events
            SET status = 'pending',
                attempts = 0,
                next_retry_at = now(),
                claimed_at = NULL,
                quarantined_at = NULL,
                poison_reason = NULL,
                last_error = NULL
          WHERE id = $1`,
        [input.eventId],
      );
    }

    return { replayCount: nextReplayCount };
  });
}
