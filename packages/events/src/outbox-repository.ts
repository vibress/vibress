import { sql, inArray } from "drizzle-orm";
import { getDb } from "@vibress/database";
import {
  outboxEvents,
  OutboxEventRow,
  NewOutboxEventRow,
} from "@vibress/database";

export type { OutboxEventRow, NewOutboxEventRow };

export const OUTBOX_CLAIM_BATCH_SIZE = 100;

export interface OutboxQuarantineScope {
  readonly publicationId: string;
  readonly applicationId?: string;
  readonly installationId?: string;
}

export type OutboxTransaction = Parameters<
  Parameters<ReturnType<typeof getDb>["transaction"]>[0]
>[0];

export interface OutboxRepository {
  insert(row: NewOutboxEventRow): Promise<void>;
  /**
   * Atomically claims up to limit dispatchable rows and marks them
   * 'delivering'. Only one dispatcher wins each row (FOR UPDATE SKIP LOCKED).
   * Rows whose availableAfter is in the future are left for later.
   */
  claimReady(opts: { limit?: number; now?: Date }): Promise<OutboxEventRow[]>;
  markPublished(ids: string[]): Promise<void>;
  /**
   * Records a failed delivery attempt. Sets attempts = attempts + 1; when
   * attempts exceed maxAttempts the row transitions to 'failed', otherwise it
   * returns to 'pending' with a backoff window via availableAfter.
   */
  markFailed(
    id: string,
    error: string,
    opts: { maxAttempts: number },
  ): Promise<void>;
  /** Reclaims claims that have been 'delivering' past the stale threshold. */
  reclaimStaleClaims(opts: {
    staleAfterMs: number;
    now?: Date;
  }): Promise<number>;
  /** Lists quarantined/failed outbox events ordered newest first (limit clamped 1..100). */
  listQuarantined(opts?: {
    limit?: number;
    scope?: OutboxQuarantineScope;
  }): Promise<OutboxEventRow[]>;
  /** Operator-initiated bounded replay of a quarantined outbox event. */
  requeueQuarantined(
    id: string,
    opts: {
      actor: string;
      reason: string;
      scope?: OutboxQuarantineScope;
      onRequeued?: (
        event: OutboxEventRow,
        tx: OutboxTransaction,
      ) => Promise<void>;
    },
  ): Promise<OutboxEventRow | null>;
  /** Deletes rows whose fate was decided long ago (retention). */
  purge(opts: { publishedBefore: Date; failedBefore: Date }): Promise<void>;
}

export class DrizzleOutboxRepository implements OutboxRepository {
  /**
   * An explicit database is required when the outbox rows live outside the
   * process-configured database (for example a disposable qualification lab).
   * The default keeps transaction-context resolution for production callers.
   */
  constructor(private readonly database?: ReturnType<typeof getDb>) {}

  private db(): ReturnType<typeof getDb> {
    return this.database ?? getDb();
  }

  async insert(row: NewOutboxEventRow): Promise<void> {
    const db = this.db();
    // The event id is the producer's dedupe key: replaying the same logical
    // mutation inside a retried transaction inserts the row at most once.
    // This is insert-idempotency, not exactly-once delivery.
    await db.insert(outboxEvents).values(row).onConflictDoNothing({
      target: outboxEvents.id,
    });
  }

  async claimReady(
    opts: { limit?: number; now?: Date } = {},
  ): Promise<OutboxEventRow[]> {
    const db = this.db();
    const limit = opts.limit ?? OUTBOX_CLAIM_BATCH_SIZE;
    const now = opts.now ?? new Date();
    const result = await db.execute(sql`
      UPDATE ${outboxEvents}
      SET status = 'delivering', updated_at = now()
      WHERE id IN (
        SELECT id FROM ${outboxEvents}
        WHERE status = 'pending'
          AND (available_after IS NULL OR available_after <= ${now})
        ORDER BY created_at ASC, id ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
    `);
    const rows = mapRows(result.rows);
    // PostgreSQL does not guarantee RETURNING row order, even when the
    // selection subquery is ordered — rows come back in scan/update order.
    // Restore the deterministic claim order (created_at, id) so dispatcher
    // delivery order is stable regardless of the execution plan. Raw
    // db.execute returns created_at as an ISO string, which compares
    // correctly as text.
    rows.sort((a, b) => {
      const ta = String(a.createdAt);
      const tb = String(b.createdAt);
      return ta < tb
        ? -1
        : ta > tb
          ? 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0;
    });
    return rows;
  }

  async markPublished(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = this.db();
    await db
      .update(outboxEvents)
      .set({
        status: "published",
        publishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(inArray(outboxEvents.id, ids));
  }

  async markFailed(
    id: string,
    error: string,
    opts: { maxAttempts: number },
  ): Promise<void> {
    const db = this.db();
    const maxAttempts = opts.maxAttempts;
    await db.execute(sql`
      UPDATE ${outboxEvents}
      SET
        attempts = attempts + 1,
        last_error = ${error.slice(0, 500)},
        status = CASE WHEN attempts + 1 >= ${maxAttempts} THEN 'failed' ELSE 'pending' END,
        quarantined_at = CASE WHEN attempts + 1 >= ${maxAttempts} THEN COALESCE(quarantined_at, now()) ELSE quarantined_at END,
        poison_reason = CASE WHEN attempts + 1 >= ${maxAttempts} THEN ${error.slice(0, 1000)} ELSE poison_reason END,
        available_after = CASE WHEN attempts + 1 >= ${maxAttempts} THEN available_after ELSE now() + make_interval(secs => (1 << (attempts + 1))) END,
        updated_at = now()
      WHERE id = ${id}
    `);
  }

  async listQuarantined(
    opts: { limit?: number; scope?: OutboxQuarantineScope } = {},
  ): Promise<OutboxEventRow[]> {
    const db = this.db();
    const rawLimit = opts.limit ?? 50;
    const limit = Math.max(1, Math.min(100, Math.trunc(rawLimit)));
    const scope = opts.scope;
    const publicationFilter = scope
      ? sql`AND payload->>'publicationId' = ${scope.publicationId}`
      : sql``;
    const applicationFilter = scope?.applicationId
      ? sql`AND payload->>'applicationId' = ${scope.applicationId}`
      : sql``;
    const installationFilter = scope?.installationId
      ? sql`AND payload->>'installationId' = ${scope.installationId}`
      : sql``;
    const result = await db.execute(sql`
      SELECT * FROM ${outboxEvents}
      WHERE (status = 'failed' OR quarantined_at IS NOT NULL)
        ${publicationFilter}
        ${applicationFilter}
        ${installationFilter}
      ORDER BY quarantined_at DESC NULLS LAST, updated_at DESC
      LIMIT ${limit}
    `);
    return mapRows(result.rows);
  }

  async requeueQuarantined(
    id: string,
    opts: {
      actor: string;
      reason: string;
      scope?: OutboxQuarantineScope;
      onRequeued?: (
        event: OutboxEventRow,
        tx: OutboxTransaction,
      ) => Promise<void>;
    },
  ): Promise<OutboxEventRow | null> {
    const actor = opts.actor?.trim();
    const reason = opts.reason?.trim();
    if (!id?.trim() || !actor) {
      throw new Error("REQUEUE_ACTOR_REQUIRED");
    }
    if (!reason || reason.length < 3) {
      throw new Error("REQUEUE_REASON_REQUIRED");
    }
    const scope = opts.scope;
    const publicationFilter = scope
      ? sql`AND payload->>'publicationId' = ${scope.publicationId}`
      : sql``;
    const applicationFilter = scope?.applicationId
      ? sql`AND payload->>'applicationId' = ${scope.applicationId}`
      : sql``;
    const installationFilter = scope?.installationId
      ? sql`AND payload->>'installationId' = ${scope.installationId}`
      : sql``;
    const db = this.db();
    return db.transaction(async (tx) => {
      const result = await tx.execute(sql`
        UPDATE ${outboxEvents}
        SET
          status = 'pending',
          attempts = 0,
          last_error = NULL,
          quarantined_at = NULL,
          poison_reason = NULL,
          lease_owner = NULL,
          available_after = now(),
          updated_at = now()
        WHERE id = ${id}
          AND (status = 'failed' OR quarantined_at IS NOT NULL)
          ${publicationFilter}
          ${applicationFilter}
          ${installationFilter}
        RETURNING *
      `);
      const requeued = mapRows(result.rows)[0] ?? null;
      if (requeued && opts.onRequeued) {
        await opts.onRequeued(requeued, tx);
      }
      return requeued;
    });
  }

  async reclaimStaleClaims(
    opts: { staleAfterMs: number; now?: Date } = { staleAfterMs: 60_000 },
  ): Promise<number> {
    const db = this.db();
    const now = opts.now ?? new Date();
    const result = await db.execute(sql`
      UPDATE ${outboxEvents}
      SET status = 'pending', updated_at = now()
      WHERE status = 'delivering'
        AND updated_at <= ${new Date(now.getTime() - opts.staleAfterMs)}
      RETURNING id
    `);
    return (result.rows ?? []).length;
  }

  async purge(opts: {
    publishedBefore: Date;
    failedBefore: Date;
  }): Promise<void> {
    const db = this.db();
    await db
      .delete(outboxEvents)
      .where(
        sql`${outboxEvents.status} = 'published' AND ${outboxEvents.publishedAt} < ${opts.publishedBefore}`,
      );
    await db
      .delete(outboxEvents)
      .where(
        sql`${outboxEvents.status} = 'failed' AND ${outboxEvents.updatedAt} < ${opts.failedBefore}`,
      );
  }
}

/** Maps raw pg rows (snake_case columns) to typed outbox rows. */
function mapRows(rows: unknown): OutboxEventRow[] {
  const raw = (Array.isArray(rows) ? rows : []) as Array<
    Record<string, unknown>
  >;
  return raw.map((r) => ({
    id: r.id as string,
    eventType: r.event_type as string,
    payload: r.payload as Record<string, unknown>,
    status: r.status as OutboxEventRow["status"],
    attempts: r.attempts as number,
    lastError: (r.last_error as string | null) ?? null,
    availableAfter: (r.available_after as Date | null) ?? null,
    publishedAt: (r.published_at as Date | null) ?? null,
    leaseOwner: (r.lease_owner as string | null) ?? null,
    fenceEpoch: (r.fence_epoch as number | null) ?? null,
    quarantinedAt: (r.quarantined_at as Date | null) ?? null,
    poisonReason: (r.poison_reason as string | null) ?? null,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  }));
}

export const defaultOutboxRepository: OutboxRepository =
  new DrizzleOutboxRepository();
