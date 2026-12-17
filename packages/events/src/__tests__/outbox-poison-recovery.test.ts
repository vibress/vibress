// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { schema } from "@vibress/database";
import { DrizzleOutboxRepository } from "../outbox-repository";
import { OutboxDispatcherWorker } from "../outbox-dispatcher";

describe("Outbox poison quarantine & operator recovery (M06-E09)", () => {
  let pool: Pool;
  let repo: DrizzleOutboxRepository;
  const createdIds: string[] = [];

  beforeAll(() => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
    const db = drizzle(pool, { schema }) as unknown as ReturnType<
      typeof import("@vibress/database").getDb
    >;
    repo = new DrizzleOutboxRepository(db);
  });

  afterAll(async () => {
    if (pool) {
      if (createdIds.length > 0) {
        await pool.query(`DELETE FROM outbox_events WHERE id = ANY($1::text[])`, [createdIds]);
      }
      await pool.end();
    }
  });

  it("quarantines terminal poison failures, lists quarantined rows, and requires explicit actor + reason to replay", async () => {
    const poisonId = `outbox-poison-${randomUUID()}`;
    createdIds.push(poisonId);

    await repo.insert({
      id: poisonId,
      eventType: "post.published",
      payload: {
        eventId: poisonId,
        eventType: "post.published",
        occurredAt: new Date().toISOString(),
        publicationId: "pub_default",
        payload: { postId: "p-1" },
      },
      status: "pending",
      attempts: 0,
      availableAfter: new Date(Date.now() - 1000),
    });

    let poisonedEventId: string | null = null;
    const dispatcher = new OutboxDispatcherWorker(
      repo,
      {
        async deliver(row) {
          if (row.id === poisonId) {
            const err = new Error("malformed envelope signature");
            err.name = "EnvelopeValidationError";
            throw err;
          }
        },
      },
      {
        maxAttempts: 5,
        onPoisonEvent: async (row) => {
          poisonedEventId = row.id;
        },
      },
    );

    await dispatcher.runDispatchCycle();
    expect(poisonedEventId).toBe(poisonId);

    const quarantined = await repo.listQuarantined({ limit: 50 });
    const hit = quarantined.find((r) => r.id === poisonId);
    expect(hit).toBeDefined();
    expect(hit?.status).toBe("failed");
    expect(hit?.quarantinedAt).not.toBeNull();
    expect(hit?.poisonReason).toContain("malformed envelope signature");

    // Fail-closed actor & reason validation
    await expect(
      repo.requeueQuarantined(poisonId, { actor: "", reason: "fixed" }),
    ).rejects.toThrow("REQUEUE_ACTOR_REQUIRED");
    await expect(
      repo.requeueQuarantined(poisonId, { actor: "ops-admin", reason: "no" }),
    ).rejects.toThrow("REQUEUE_REASON_REQUIRED");

    // Authorized replay resets state cleanly back to pending
    const replayed = await repo.requeueQuarantined(poisonId, {
      actor: "ops-admin-1",
      reason: "reconciled signing key after rotation",
    });
    expect(replayed).not.toBeNull();
    expect(replayed?.status).toBe("pending");
    expect(replayed?.attempts).toBe(0);
    expect(replayed?.quarantinedAt).toBeNull();
    expect(replayed?.poisonReason).toBeNull();
  });
});
