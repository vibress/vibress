import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { getDbPool, closeDbPool, runMigrations } from "@vibress/database";
import { getRedisClient, closeRedisClient } from "@vibress/cache";
import {
  DrizzleOutboxRepository,
  OutboxDispatcherWorker,
} from "@vibress/events";
import {
  Queue,
  Worker,
  QUEUE_NAMES,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
} from "@vibress/queue";
import { createStaticRecoveryFence } from "@vibress/security";
import { buildApp } from "../../apps/api/src/main";
import crypto from "node:crypto";

describe("Multi-replica crash recovery & rolling fence safety", () => {
  beforeAll(async () => {
    await runMigrations();
  });

  afterAll(async () => {
    await closeDbPool();
    await closeRedisClient();
  });

  it("reclaims stale unquiesced outbox claim across surviving replica without losing or duplicating delivery", async () => {
    const pool = getDbPool();
    const repo = new DrizzleOutboxRepository();
    const eventId = crypto.randomUUID();
    const deliveredBy: string[] = [];

    // Simulate a crashed replica that died mid-delivery with an expired lease.
    await pool.query(
      `INSERT INTO outbox_events (id, event_type, payload, status, attempts, available_after, locked_until, created_at, updated_at)
       VALUES ($1, 'post.published', $2::jsonb, 'delivering', 1, NOW() - INTERVAL '10 seconds', NOW() - INTERVAL '5 seconds', NOW(), NOW())`,
      [
        eventId,
        JSON.stringify({
          eventId,
          eventType: "post.published",
          occurredAt: new Date().toISOString(),
          publicationId: "pub_default",
          payload: { id: "crash-recovery-post" },
        }),
      ],
    );

    const replicaA = new OutboxDispatcherWorker(
      repo,
      {
        deliver: async (row) => {
          if (row.id === eventId) deliveredBy.push("replica-a");
        },
      },
      { staleClaimMs: 1000 },
    );
    const replicaB = new OutboxDispatcherWorker(
      repo,
      {
        deliver: async (row) => {
          if (row.id === eventId) deliveredBy.push("replica-b");
        },
      },
      { staleClaimMs: 1000 },
    );

    try {
      // Run both replicas concurrently (FOR UPDATE SKIP LOCKED ensures single claim).
      await Promise.all([
        replicaA.runDispatchCycle(),
        replicaB.runDispatchCycle(),
      ]);
      expect(deliveredBy).toHaveLength(1);

      const statusRes = await pool.query(
        "SELECT status, locked_until FROM outbox_events WHERE id = $1",
        [eventId],
      );
      expect(statusRes.rows[0]?.status).toBe("published");
    } finally {
      await replicaA.stop();
      await replicaB.stop();
      await pool.query("DELETE FROM outbox_events WHERE id = $1", [eventId]);
    }
  });

  it("preserves BullMQ queue continuity when one worker replica shuts down and another takes over", async () => {
    const redis = getRedisClient();
    const prefix = `replica:crash-${crypto.randomBytes(4).toString("hex")}:rep-test:bull`;
    const isolation = getQueueIsolationOptions({
      VIBRESS_REQUIRE_INSTALLATION_ISOLATION: "1",
      VIBRESS_INSTALLATION_ID: "rep-test",
      VIBRESS_QUEUE_PREFIX: prefix,
    });

    const queue = new Queue(QUEUE_NAMES.SEARCH, {
      connection: getBullMqRedisConnection(),
      ...isolation,
    });

    const processed: string[] = [];
    const worker1 = new Worker(
      QUEUE_NAMES.SEARCH,
      async (job) => {
        processed.push(`w1:${job.id}`);
      },
      { connection: getBullMqRedisConnection(), ...isolation, concurrency: 1 },
    );
    await worker1.waitUntilReady();

    await queue.add("index-1", { scope: "publication", publicationId: "pub_alpha", op: "upsert" });
    await new Promise((r) => setTimeout(r, 250));
    await worker1.close();

    let resolveSecond!: () => void;
    const secondDone = new Promise<void>((r) => {
      resolveSecond = r;
    });
    const worker2 = new Worker(
      QUEUE_NAMES.SEARCH,
      async (job) => {
        processed.push(`w2:${job.id}`);
        resolveSecond();
      },
      { connection: getBullMqRedisConnection(), ...isolation, concurrency: 1 },
    );
    try {
      await worker2.waitUntilReady();
      await queue.add("index-2", { scope: "publication", publicationId: "pub_alpha", op: "upsert" });
      await secondDone;
      expect(processed).toHaveLength(2);
    } finally {
      await worker2.close();
      const keys = await redis.keys(`${prefix}:*`);
      if (keys.length > 0) await redis.del(...keys);
      await queue.close();
    }
  }, 20_000);

  it("allows active API replica to serve while fenced replica returns 503 readiness and blocks writes", async () => {
    const activeApp = buildApp({
      recoveryFence: createStaticRecoveryFence(true, "ACTIVE", "ACTIVE"),
    });
    const fencedApp = buildApp({
      recoveryFence: createStaticRecoveryFence(false, "PROTOCOL_REPAIR_PREPARED", "REPAIR_PREPARED"),
    });

    try {
      const [activeReady, fencedReady, fencedPost] = await Promise.all([
        activeApp.inject({ method: "GET", url: "/health/ready" }),
        fencedApp.inject({ method: "GET", url: "/health/ready" }),
        fencedApp.inject({
          method: "POST",
          url: "/api/public/v1/analytics/events",
          payload: { event: "post.view" },
        }),
      ]);
      expect(activeReady.statusCode).toBe(200);
      expect(fencedReady.statusCode).toBe(503);
      expect(fencedPost.statusCode).toBe(503);
      expect(fencedPost.json()).toMatchObject({
        errors: [{ code: "RECOVERY_FENCED" }],
      });
    } finally {
      await Promise.all([activeApp.close(), fencedApp.close()]);
    }
  });
});
