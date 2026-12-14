// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildQueueTeardown,
  createQueueProbeJobs,
  finalizePerfReport,
  runQueueDrainProbe,
  runQueueProbe,
  selectQueueProbePosts,
  verifyQueueProbeIndex,
  writePerfReport,
} from "../platform/readiness/perf-queue-probe.mjs";

const POST_COUNT = 50;

function makePosts(count = POST_COUNT) {
  return Array.from({ length: count }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    publicationId: index % 2 === 0 ? "pub_alpha" : "pub_beta",
  }));
}

function makeEvents() {
  const listeners = new Map();
  return {
    on: vi.fn((name, listener) => {
      const handlers = listeners.get(name) ?? new Set();
      handlers.add(listener);
      listeners.set(name, handlers);
      return this;
    }),
    off: vi.fn((name, listener) => listeners.get(name)?.delete(listener)),
    waitUntilReady: vi.fn(async () => undefined),
    emit(name, payload) {
      for (const listener of listeners.get(name) ?? []) listener(payload);
    },
    close: vi.fn(async () => undefined),
  };
}

function successfulEventWork(events) {
  return async (jobs) => {
    for (const job of jobs) {
      events.emit("active", { jobId: job.opts.jobId });
      await new Promise((resolve) => setImmediate(resolve));
      events.emit("completed", { jobId: job.opts.jobId });
    }
  };
}

function makeQueue(events, addBulk = successfulEventWork(events)) {
  return {
    addBulk: vi.fn(addBulk),
    getJob: vi.fn(async () => null),
    close: vi.fn(async () => undefined),
  };
}

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true });
});

describe("readiness queue probe", () => {
  it("selects seeded post UUIDs, preserves publication IDs, and verifies index rows", async () => {
    const rows = makePosts().map(({ id, publicationId }) => ({
      id,
      publication_id: publicationId,
    }));
    const pgPool = { query: vi.fn(async () => ({ rows })) };

    const posts = await selectQueueProbePosts(pgPool, POST_COUNT);
    const jobs = createQueueProbeJobs(posts, "perf-test");

    expect(pgPool.query).toHaveBeenCalledWith(
      expect.stringContaining("readiness-perf-%"),
      [POST_COUNT],
    );
    await expect(
      selectQueueProbePosts(
        { query: async () => ({ rows: rows.slice(0, POST_COUNT - 1) }) },
        POST_COUNT,
      ),
    ).rejects.toThrow(/requires 50 seeded readiness-perf posts/);
    expect(jobs.map(({ data }) => data.doc.entityId)).toEqual(
      rows.map(({ id }) => id),
    );
    expect(jobs.map(({ data }) => data.publicationId)).toEqual(
      rows.map(({ publication_id }) => publication_id),
    );
    expect(jobs.every(({ data }) => data.doc.entityType === "post")).toBe(true);

    const indexPool = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    expect(await verifyQueueProbeIndex(indexPool, posts)).toEqual([]);
    expect(indexPool.query.mock.calls[0][1]).toEqual([
      rows.map(({ publication_id }) => publication_id),
      rows.map(({ id }) => id),
    ]);

    const missing = [{ publication_id: "pub_beta", entity_id: rows[1].id }];
    await expect(
      verifyQueueProbeIndex({ query: async () => ({ rows: missing }) }, posts),
    ).resolves.toEqual(missing);
  });

  it("uses ready-before-enqueue events for complete timing samples without polling job state", async () => {
    const events = makeEvents();
    const queue = makeQueue(events);
    const posts = makePosts();
    const verifyIndex = vi.fn(async () => []);

    const result = await runQueueProbe({
      queue,
      events,
      posts,
      runId: "perf-events",
      verifyIndex,
      enqueueTimeoutMs: 1000,
      completionTimeoutMs: 1000,
      cleanupTimeoutMs: 1000,
    });

    expect(events.waitUntilReady).toHaveBeenCalledOnce();
    expect(events.waitUntilReady.mock.invocationCallOrder[0]).toBeLessThan(
      queue.addBulk.mock.invocationCallOrder[0],
    );
    expect(result.status).toBe("PASS");
    expect(result.waitSamplesMs).toHaveLength(POST_COUNT);
    expect(result.serviceSamplesMs).toHaveLength(POST_COUNT);
    expect(verifyIndex).toHaveBeenCalledOnce();
    expect(queue.getJob).toHaveBeenCalledTimes(POST_COUNT);
    expect(queue.close).toHaveBeenCalledOnce();
    expect(events.close).toHaveBeenCalledOnce();
  });

  it("fails closed on failed events and missing completion events", async () => {
    const failedEvents = makeEvents();
    const failedQueue = makeQueue(failedEvents, async (jobs) => {
      for (const [index, job] of jobs.entries()) {
        failedEvents.emit("active", { jobId: job.opts.jobId });
        failedEvents.emit(
          index === 0 ? "failed" : "completed",
          index === 0
            ? { jobId: job.opts.jobId, failedReason: "mock failure" }
            : { jobId: job.opts.jobId },
        );
      }
    });
    const failed = await runQueueProbe({
      queue: failedQueue,
      events: failedEvents,
      posts: makePosts(),
      runId: "perf-failed",
      verifyIndex: async () => [],
      enqueueTimeoutMs: 1000,
      completionTimeoutMs: 1000,
      cleanupTimeoutMs: 1000,
    });
    expect(failed.status).toBe("FAIL");
    expect(failed.counts.failed).toBe(1);
    expect(failed.failures.join(" ")).toContain("mock failure");

    const missingEvents = makeEvents();
    const missingQueue = makeQueue(missingEvents, async () => undefined);
    const missing = await runQueueProbe({
      queue: missingQueue,
      events: missingEvents,
      posts: makePosts(),
      runId: "perf-missing",
      verifyIndex: async () => [],
      enqueueTimeoutMs: 1000,
      completionTimeoutMs: 5,
      cleanupTimeoutMs: 1000,
    });
    expect(missing.status).toBe("FAIL");
    expect(missing.counts.missing).toBe(POST_COUNT);
    expect(missing.failures.join(" ")).toMatch(/completion events/i);
  });

  it("rejects incomplete event samples and completed jobs without index rows", async () => {
    const events = makeEvents();
    const queue = makeQueue(events, async (jobs) => {
      for (const [index, job] of jobs.entries()) {
        if (index > 0) events.emit("active", { jobId: job.opts.jobId });
        events.emit("completed", { jobId: job.opts.jobId });
      }
    });
    const result = await runQueueProbe({
      queue,
      events,
      posts: makePosts(),
      runId: "perf-index-missing",
      verifyIndex: async () => [
        { publication_id: "pub_alpha", entity_id: makePosts()[0].id },
      ],
      enqueueTimeoutMs: 1000,
      completionTimeoutMs: 1000,
      cleanupTimeoutMs: 1000,
    });

    expect(result.status).toBe("FAIL");
    expect(result.waitSamplesMs).toHaveLength(POST_COUNT - 1);
    expect(result.failures.join(" ")).toMatch(
      /queue wait samples 49 != enqueued 50/,
    );
    expect(result.failures.join(" ")).toMatch(/index rows missing/);
  });

  it("waits for a timed-out enqueue to settle before checking owned IDs", async () => {
    const events = makeEvents();
    let enqueueSettled = false;
    const queue = makeQueue(events, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      enqueueSettled = true;
    });
    queue.getJob.mockImplementation(async () => {
      expect(enqueueSettled).toBe(true);
      return null;
    });

    const result = await runQueueProbe({
      queue,
      events,
      posts: makePosts(),
      runId: "perf-late",
      verifyIndex: async () => [],
      enqueueTimeoutMs: 5,
      completionTimeoutMs: 100,
      cleanupTimeoutMs: 100,
    });

    expect(result.status).toBe("FAIL");
    expect(result.cleanup.status).toBe("PASS");
    expect(queue.getJob).toHaveBeenCalledTimes(POST_COUNT);
  });

  it("marks permanently unsettled enqueue cleanup invalid without a pre-write lookup", async () => {
    const events = makeEvents();
    const queue = makeQueue(events, () => new Promise(() => {}));

    const result = await runQueueProbe({
      queue,
      events,
      posts: makePosts(),
      runId: "perf-stuck",
      verifyIndex: async () => [],
      enqueueTimeoutMs: 5,
      completionTimeoutMs: 100,
      cleanupTimeoutMs: 5,
    });

    expect(queue.getJob).not.toHaveBeenCalled();
    expect(result.cleanup.status).toBe("FAIL");
    expect(result.cleanup.teardownRequired).toBe(true);
    expect(result.cleanup.unresolvedJobIds).toHaveLength(POST_COUNT);
    expect(
      finalizePerfReport({ verdict: "FAIL", queueDrain: result }).verdict,
    ).toBe("INVALID");
  });

  it("makes queue and event-stream close failures invalidate the report", async () => {
    const events = makeEvents();
    events.close.mockRejectedValueOnce(new Error("event stream close failed"));
    const queue = makeQueue(events);
    queue.close.mockRejectedValueOnce(new Error("queue close failed"));

    const result = await runQueueProbe({
      queue,
      events,
      posts: makePosts(),
      runId: "perf-close-failed",
      verifyIndex: async () => [],
      enqueueTimeoutMs: 1000,
      completionTimeoutMs: 1000,
      cleanupTimeoutMs: 1000,
    });

    expect(result.cleanup.status).toBe("FAIL");
    expect(result.failures.join(" ")).toContain("event stream close failed");
    expect(result.failures.join(" ")).toContain("queue close failed");
    expect(
      finalizePerfReport({ verdict: "RESTRICTED_PASS", queueDrain: result })
        .verdict,
    ).toBe("INVALID");
  });

  it("propagates pool/report cleanup failures to INVALID and writes reports privately and exclusively", () => {
    const report = finalizePerfReport({ verdict: "RESTRICTED_PASS" }, [
      "PostgreSQL pool cleanup failed",
    ]);
    expect(report.verdict).toBe("INVALID");
    expect(report.cleanupErrors).toEqual(["PostgreSQL pool cleanup failed"]);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibress-perf-report-"));
    tempDirs.push(dir);
    const reportPath = path.join(dir, "report.json");
    writePerfReport(reportPath, report);
    const mode = fs.statSync(reportPath).mode & 0o777;
    expect(mode & 0o077).toBe(0);
    expect(() => writePerfReport(reportPath, report)).toThrow();
  });

  it("builds a checked teardown-helper invocation with the recorded fixture identity", () => {
    const teardown = buildQueueTeardown({
      dockerBinary: "/usr/local/bin/docker",
      dockerContext: "approved-local",
      dockerEndpoint: "unix:///Users/test/.docker/run/docker.sock",
      dockerEngineId: "approved-engine",
      fixtureId: "a1b2c3d4e5f6",
      composeProject: "vibress-perf-a1b2c3d4e5f6",
      readinessDir: "/private/fixture dir",
      tlsPort: "15443",
      postgresPort: "15432",
      redisPort: "16379",
      workingDirectory: "/workspace/vibress",
    });

    expect(teardown).toEqual({
      composeProject: "vibress-perf-a1b2c3d4e5f6",
      dockerContext: "approved-local",
      dockerEndpoint: "unix:///Users/test/.docker/run/docker.sock",
      dockerEngineId: "approved-engine",
      workingDirectory: "/workspace/vibress",
      command: [
        process.execPath,
        "scripts/platform/readiness/teardown-perf-fixture.mjs",
        "--fixture-id",
        "a1b2c3d4e5f6",
        "--project",
        "vibress-perf-a1b2c3d4e5f6",
        "--context",
        "approved-local",
        "--endpoint",
        "unix:///Users/test/.docker/run/docker.sock",
        "--engine-id",
        "approved-engine",
        "--docker-binary",
        "/usr/local/bin/docker",
        "--readiness-dir",
        "/private/fixture dir",
        "--tls-port",
        "15443",
        "--postgres-port",
        "15432",
        "--redis-port",
        "16379",
      ],
    });
    expect(JSON.stringify(teardown)).not.toContain("POSTGRES_PASSWORD");
  });

  it("passes the verified identity through the normal cleanup path", async () => {
    const events = makeEvents();
    const queue = makeQueue(events);
    queue.close.mockRejectedValueOnce(new Error("queue close failed"));
    const queueRuntime = {
      Queue: class {
        constructor() {
          return queue;
        }
      },
      QueueEvents: class {
        constructor() {
          return events;
        }
      },
      QUEUE_NAMES: { SEARCH: "search" },
      getBullMqRedisConnection: () => ({}),
      getQueueIsolationOptions: () => ({}),
    };
    const pgPool = {
      query: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              id: "00000000-0000-4000-8000-000000000001",
              publication_id: "pub_alpha",
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }),
    };

    const result = await runQueueDrainProbe({
      pgPool,
      readinessDir: "/private/fixture",
      redisUrl: "redis://:synthetic@127.0.0.1:56379",
      count: 1,
      tlsPort: "15443",
      postgresPort: "15432",
      redisPort: "16379",
      dockerBinary: "/usr/local/bin/docker",
      dockerContext: "approved-local",
      dockerEndpoint: "unix:///Users/test/.docker/run/docker.sock",
      dockerEngineId: "approved-engine",
      fixtureId: "a1b2c3d4e5f6",
      composeProject: "vibress-perf-a1b2c3d4e5f6",
      queueRuntime,
    });

    expect(result.cleanup.teardown.command).toContain(
      "unix:///Users/test/.docker/run/docker.sock",
    );
    expect(result.cleanup.teardown.command).toContain("approved-engine");
  });

  it("passes the verified identity through the error cleanup path", async () => {
    const queue = makeQueue(makeEvents());
    queue.close.mockRejectedValueOnce(new Error("queue close failed"));
    const queueRuntime = {
      Queue: class {
        constructor() {
          return queue;
        }
      },
      QueueEvents: class {
        constructor() {
          throw new Error("QueueEvents construction failed");
        }
      },
      QUEUE_NAMES: { SEARCH: "search" },
      getBullMqRedisConnection: () => ({}),
      getQueueIsolationOptions: () => ({}),
    };
    const pgPool = {
      query: vi.fn(async () => ({
        rows: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            publication_id: "pub_alpha",
          },
        ],
      })),
    };

    const result = await runQueueDrainProbe({
      pgPool,
      readinessDir: "/private/fixture",
      redisUrl: "redis://:synthetic@127.0.0.1:56379",
      count: 1,
      tlsPort: "15443",
      postgresPort: "15432",
      redisPort: "16379",
      dockerBinary: "/usr/local/bin/docker",
      dockerContext: "approved-local",
      dockerEndpoint: "unix:///Users/test/.docker/run/docker.sock",
      dockerEngineId: "approved-engine",
      fixtureId: "a1b2c3d4e5f6",
      composeProject: "vibress-perf-a1b2c3d4e5f6",
      queueRuntime,
    });

    expect(result.cleanup.teardown.command).toContain(
      "unix:///Users/test/.docker/run/docker.sock",
    );
    expect(result.cleanup.teardown.command).toContain("approved-engine");
  });

  it("rejects an unsafe teardown port before queue or database work", async () => {
    const pgPool = { query: vi.fn() };

    await expect(
      runQueueDrainProbe({
        pgPool,
        readinessDir: "/private/fixture",
        redisUrl: "redis://:synthetic@127.0.0.1:56379",
        count: 1,
        tlsPort: "15443",
        postgresPort: "5432",
        redisPort: "16379",
        dockerBinary: "/usr/local/bin/docker",
        dockerContext: "approved-local",
        dockerEndpoint: "unix:///Users/test/.docker/run/docker.sock",
        dockerEngineId: "approved-engine",
        fixtureId: "a1b2c3d4e5f6",
        composeProject: "vibress-perf-a1b2c3d4e5f6",
        queueRuntime: {},
      }),
    ).rejects.toThrow(/READINESS_PG_PORT/i);
    expect(pgPool.query).not.toHaveBeenCalled();
  });

  it("rejects duplicate teardown ports before queue or database work", async () => {
    const pgPool = { query: vi.fn() };

    await expect(
      runQueueDrainProbe({
        pgPool,
        readinessDir: "/private/fixture",
        redisUrl: "redis://:synthetic@127.0.0.1:56379",
        count: 1,
        tlsPort: "15443",
        postgresPort: "15443",
        redisPort: "16379",
        dockerBinary: "/usr/local/bin/docker",
        dockerContext: "approved-local",
        dockerEndpoint: "unix:///Users/test/.docker/run/docker.sock",
        dockerEngineId: "approved-engine",
        fixtureId: "a1b2c3d4e5f6",
        composeProject: "vibress-perf-a1b2c3d4e5f6",
        queueRuntime: {},
      }),
    ).rejects.toThrow(/must be unique/i);
    expect(pgPool.query).not.toHaveBeenCalled();
  });
});