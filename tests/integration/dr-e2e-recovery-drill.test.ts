import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { getDbPool, closeDbPool, runMigrations } from "@vibress/database";
import { getRedisClient, closeRedisClient } from "@vibress/cache";
import {
  Queue,
  Worker,
  QUEUE_NAMES,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
} from "@vibress/queue";
import {
  DrizzleOutboxRepository,
  OutboxDispatcherWorker,
} from "@vibress/events";
import { createStaticRecoveryFence } from "@vibress/security";
import { Pool } from "pg";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertDisposableTestDatabaseEndpoint } from "../disposable-database-preflight";

function runPgTool(
  tool: "pg_dump" | "pg_restore",
  dbUrl: URL,
  args: string[],
  input?: Buffer,
): Buffer {
  const password = decodeURIComponent(dbUrl.password || "");
  const useHostNetwork = process.platform === "linux";
  // Keep the client at PG16; newer pg_restore emits PG17-only settings when
  // restoring archives into the PG16 server this drill is required to cover.
  const isLoopback = dbUrl.hostname === "127.0.0.1" || dbUrl.hostname === "localhost";
  const dockerHost = useHostNetwork
    ? isLoopback
      ? "127.0.0.1"
      : dbUrl.hostname
    : isLoopback
      ? "host.docker.internal"
      : dbUrl.hostname;
  const dockerNetworkArgs = useHostNetwork
    ? ["--network", "host"]
    : ["--add-host=host.docker.internal:host-gateway"];
  const rewrittenArgs = args.map((arg, idx) =>
    idx > 0 && args[idx - 1] === "-h" ? dockerHost : arg,
  );
  return execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      ...dockerNetworkArgs,
      "-e",
      "PGPASSWORD",
      "postgres:16.16-alpine",
      tool,
      ...rewrittenArgs,
    ],
    {
      input,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, PGPASSWORD: password },
    },
  );
}

describe("PHASE 10: Complete Disaster Recovery (DR) & Operational Drill", () => {
  beforeAll(async () => {
    assertDisposableTestDatabaseEndpoint();
    await runMigrations();
  });

  afterAll(async () => {
    await closeDbPool();
    await closeRedisClient();
  });

  it("executes real pg_dump and pg_restore into a separate database, validating schema, rows, and checksums", async () => {
    const dbUrl = assertDisposableTestDatabaseEndpoint();
    const dbUrlStr = dbUrl.toString();
    if (dbUrl.hostname !== "127.0.0.1" && dbUrl.hostname !== "localhost") {
      throw new Error(
        "DR recovery drill requires a disposable database published on loopback for the pinned PG16 client container",
      );
    }
    const pool = getDbPool();
    const sourceDb = dbUrl.pathname.replace(/^\//, "");
    const targetDb = `vibress_dr_${crypto.randomBytes(6).toString("hex")}`;
    const sentinelId = crypto.randomUUID();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibress-dr-test-"));
    const dumpPath = path.join(tmpDir, "source.pgdump");
    let sentinelInserted = false;
    let targetDatabaseCreated = false;

    try {
    await pool.query(
      `INSERT INTO outbox_events (id, event_type, payload, status, attempts, created_at, updated_at)
       VALUES ($1, 'dr.backup.sentinel', '{"ok":true}'::jsonb, 'published', 0, NOW(), NOW())`,
      [sentinelId],
    );
    sentinelInserted = true;

    const sourceRoles = await pool.query(
      "SELECT id, name, key FROM roles ORDER BY key",
    );
    expect(sourceRoles.rows.length).toBeGreaterThan(0);
    const originalChecksum = crypto
      .createHash("sha256")
      .update(JSON.stringify(sourceRoles.rows))
      .digest("hex");

    const host = dbUrl.hostname || "127.0.0.1";
    const port = dbUrl.port || "5432";
    const user = decodeURIComponent(dbUrl.username || "vibress");

      const dumpBytes = runPgTool("pg_dump", dbUrl, [
        "-h",
        host,
        "-p",
        port,
        "-U",
        user,
        "-d",
        sourceDb,
        "--format=custom",
      ]);
      fs.writeFileSync(dumpPath, dumpBytes);

      await pool.query(`CREATE DATABASE "${targetDb}"`);
      targetDatabaseCreated = true;
      runPgTool(
        "pg_restore",
        dbUrl,
        [
          "-h",
          host,
          "-p",
          port,
          "-U",
          user,
          "-d",
          targetDb,
          "--no-owner",
          "--exit-on-error",
          "--single-transaction",
        ],
        fs.readFileSync(dumpPath),
      );

      const targetUrl = new URL(dbUrlStr);
      targetUrl.pathname = `/${targetDb}`;
      const restoredPool = new Pool({ connectionString: targetUrl.toString() });
      try {
        const restoredRoles = await restoredPool.query(
          "SELECT id, name, key FROM roles ORDER BY key",
        );
        const restoredChecksum = crypto
          .createHash("sha256")
          .update(JSON.stringify(restoredRoles.rows))
          .digest("hex");
        expect(restoredChecksum).toBe(originalChecksum);

        const sentinelRes = await restoredPool.query(
          "SELECT id, event_type, status FROM outbox_events WHERE id = $1",
          [sentinelId],
        );
        expect(sentinelRes.rows).toHaveLength(1);
        expect(sentinelRes.rows[0]?.event_type).toBe("dr.backup.sentinel");
      } finally {
        await restoredPool.end();
      }
    } finally {
      try {
        if (sentinelInserted) {
          await pool.query("DELETE FROM outbox_events WHERE id = $1", [sentinelId]);
        }
      } finally {
        try {
          if (targetDatabaseCreated) {
            await pool.query(`DROP DATABASE "${targetDb}" WITH (FORCE)`);
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }
  }, 120_000);

  it("executes Redis & BullMQ isolated queue continuity drill", async () => {
    const redis = getRedisClient();
    const prefix = `dr:drill-${crypto.randomBytes(4).toString("hex")}:dr-drill:bull`;
    const isolation = getQueueIsolationOptions({
      VIBRESS_REQUIRE_INSTALLATION_ISOLATION: "1",
      VIBRESS_INSTALLATION_ID: "dr-drill",
      VIBRESS_QUEUE_PREFIX: prefix,
    });

    const queue = new Queue(QUEUE_NAMES.ANALYTICS, {
      connection: getBullMqRedisConnection(),
      ...isolation,
    });
    let processedJobId: string | undefined;
    let resolveProcessed!: () => void;
    const processed = new Promise<void>((resolve) => {
      resolveProcessed = resolve;
    });
    const worker = new Worker(
      QUEUE_NAMES.ANALYTICS,
      async (job) => {
        processedJobId = job.id;
        resolveProcessed();
      },
      {
        connection: getBullMqRedisConnection(),
        ...isolation,
        concurrency: 1,
      },
    );
    try {
      await worker.waitUntilReady();
      await queue.add("dr-probe", {
        scope: "system",
        probe: true,
      });
      await processed;
    } finally {
      await worker.close();
    }
    expect(processedJobId).toBeTruthy();

    const keys = await redis.keys(`${prefix}:*`);
    expect(keys.length).toBeGreaterThan(0);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await queue.close();
  }, 20_000);

  it("enforces recovery fencing on OutboxDispatcherWorker and resumes cleanly once ACTIVE", async () => {
    const pool = getDbPool();
    const repo = new DrizzleOutboxRepository();
    const eventId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO outbox_events (id, event_type, payload, status, attempts, available_after, created_at, updated_at)
       VALUES ($1, 'post.published', $2::jsonb, 'pending', 0, NOW() - INTERVAL '1 second', NOW(), NOW())`,
      [
        eventId,
        JSON.stringify({
          eventId,
          eventType: "post.published",
          occurredAt: new Date().toISOString(),
          publicationId: "pub_default",
          payload: { id: "dr-post-1" },
        }),
      ],
    );

    const delivered: string[] = [];
    try {
      const fencedDispatcher = new OutboxDispatcherWorker(
        repo,
        {
          deliver: async (row) => {
            delivered.push(row.id);
          },
        },
        {
          recoveryFence: createStaticRecoveryFence(
            false,
            "PROTOCOL_RECOVERY_PENDING",
            "RECOVERY_PENDING",
          ),
        },
      );
      await expect(fencedDispatcher.runDispatchCycle()).rejects.toThrow(
        /Recovery fence blocked/,
      );
      expect(delivered).toHaveLength(0);

      const activeDispatcher = new OutboxDispatcherWorker(
        repo,
        {
          deliver: async (row) => {
            delivered.push(row.id);
          },
        },
        {
          recoveryFence: createStaticRecoveryFence(true, "ACTIVE", "ACTIVE"),
        },
      );
      await activeDispatcher.runDispatchCycle();
      await activeDispatcher.stop();

      expect(delivered).toContain(eventId);
      const statusRes = await pool.query(
        "SELECT status FROM outbox_events WHERE id = $1",
        [eventId],
      );
      expect(statusRes.rows[0]?.status).toBe("published");
    } finally {
      await pool.query("DELETE FROM outbox_events WHERE id = $1", [eventId]);
    }
  });
});
