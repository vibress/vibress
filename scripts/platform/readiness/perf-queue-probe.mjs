import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  cleanupOwnedQueueJobs,
  evaluateQueueDrain,
  validateReadinessPort,
  validatePerfFixtureIdentity,
  withTimeout,
} from "./perf-profiles.mjs";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHILD_PROCESS_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 10_000;

export function buildQueueTeardown({
  dockerBinary,
  dockerContext,
  dockerEndpoint,
  dockerEngineId,
  fixtureId,
  composeProject,
  readinessDir,
  tlsPort,
  postgresPort,
  redisPort,
  workingDirectory,
}) {
  validatePerfFixtureIdentity({ fixtureId, composeProject });
  const ports = [
    validateReadinessPort(tlsPort, "READINESS_TLS_PORT"),
    validateReadinessPort(postgresPort, "READINESS_PG_PORT"),
    validateReadinessPort(redisPort, "READINESS_REDIS_PORT"),
  ];
  if (new Set(ports).size !== ports.length) {
    throw new Error("Readiness teardown ports must be unique");
  }
  if (
    typeof dockerBinary !== "string" ||
    !path.isAbsolute(dockerBinary) ||
    typeof dockerContext !== "string" ||
    !/^[A-Za-z0-9_.-]+$/.test(dockerContext) ||
    typeof dockerEndpoint !== "string" ||
    !dockerEndpoint.startsWith("unix://") ||
    dockerEndpoint.includes("\0") ||
    typeof dockerEngineId !== "string" ||
    !dockerEngineId.trim() ||
    !path.isAbsolute(readinessDir) ||
    !path.isAbsolute(workingDirectory)
  ) {
    throw new Error("Invalid verified readiness teardown identity");
  }
  return {
    composeProject,
    dockerContext,
    dockerEndpoint,
    dockerEngineId,
    workingDirectory,
    command: [
      process.execPath,
      "scripts/platform/readiness/teardown-perf-fixture.mjs",
      "--fixture-id",
      fixtureId,
      "--project",
      composeProject,
      "--context",
      dockerContext,
      "--endpoint",
      dockerEndpoint,
      "--engine-id",
      dockerEngineId,
      "--docker-binary",
      dockerBinary,
      "--readiness-dir",
      readinessDir,
      "--tls-port",
      ports[0],
      "--postgres-port",
      ports[1],
      "--redis-port",
      ports[2],
    ],
  };
}

export async function runQueueDrainProbe({
  pgPool,
  readinessDir,
  redisUrl,
  count,
  tlsPort,
  postgresPort,
  redisPort,
  dockerBinary,
  dockerContext,
  dockerEndpoint,
  dockerEngineId,
  fixtureId,
  composeProject,
  queueRuntime,
}) {
  const teardown = buildQueueTeardown({
    dockerBinary,
    dockerContext,
    dockerEndpoint,
    dockerEngineId,
    fixtureId,
    composeProject,
    readinessDir,
    tlsPort,
    postgresPort,
    redisPort,
    workingDirectory: fileURLToPath(new URL("../../../", import.meta.url)),
  });
  const posts = await selectQueueProbePosts(pgPool, count);
  const queueModule =
    queueRuntime ??
    (await import("@vibress/queue").catch(
      () => import("../../../packages/queue/src/index.ts"),
    ));
  const previousRedisUrl = process.env.REDIS_URL;
  process.env.REDIS_URL = redisUrl;
  const runId = `perf-${randomUUID()}`;
  let queue;
  let events;
  try {
    const {
      Queue,
      QueueEvents,
      QUEUE_NAMES,
      getBullMqRedisConnection,
      getQueueIsolationOptions,
    } = queueModule;
    queue = new Queue(QUEUE_NAMES.SEARCH, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });
    events = new QueueEvents(QUEUE_NAMES.SEARCH, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });
    const result = await runQueueProbe({
      queue,
      events,
      posts,
      runId,
      verifyIndex: async (selectedPosts) =>
        verifyQueueProbeIndex(pgPool, selectedPosts),
      enqueueTimeoutMs: CHILD_PROCESS_TIMEOUT_MS,
      completionTimeoutMs: 60_000,
      cleanupTimeoutMs: CLEANUP_TIMEOUT_MS,
    });
    return {
      ...result,
      cleanup: {
        ...result.cleanup,
        teardown: result.cleanup.teardownRequired ? teardown : null,
      },
    };
  } catch (error) {
    const cleanupErrors = [];
    for (const [name, close] of [
      ["Queue event stream cleanup", () => events?.close()],
      ["Queue connection cleanup", () => queue?.close()],
    ]) {
      try {
        await withTimeout(close(), CLEANUP_TIMEOUT_MS, name);
      } catch (cleanupError) {
        cleanupErrors.push(
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError),
        );
      }
    }
    const teardownRequired = cleanupErrors.length > 0;
    return {
      status: "FAIL",
      counts: { completed: 0, failed: 0, missing: count },
      waitSamplesMs: [],
      serviceSamplesMs: [],
      elapsedMs: 0,
      failures: [
        error instanceof Error ? error.message : String(error),
        ...cleanupErrors,
      ],
      cleanup: {
        status: teardownRequired ? "FAIL" : "PASS",
        removedJobIds: [],
        unresolvedJobIds: [],
        activeJobIds: [],
        errors: cleanupErrors,
        teardownRequired,
        teardown: teardownRequired ? teardown : null,
      },
    };
  } finally {
    if (previousRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = previousRedisUrl;
  }
}

export async function selectQueueProbePosts(pgPool, count) {
  if (
    !pgPool ||
    typeof pgPool.query !== "function" ||
    !Number.isSafeInteger(count) ||
    count <= 0
  ) {
    throw new Error("Invalid queue probe post selection input");
  }
  const { rows } = await pgPool.query(
    "SELECT id::text AS id, publication_id FROM posts WHERE slug LIKE 'readiness-perf-%' ORDER BY slug LIMIT $1",
    [count],
  );
  if (!Array.isArray(rows) || rows.length < count) {
    throw new Error(
      `Queue probe requires ${count} seeded readiness-perf posts; found ${rows?.length ?? 0}`,
    );
  }
  const posts = rows.slice(0, count).map(({ id, publication_id }) => ({
    id,
    publicationId: publication_id,
  }));
  if (
    posts.some(
      ({ id, publicationId }) =>
        typeof id !== "string" ||
        !UUID_PATTERN.test(id) ||
        typeof publicationId !== "string" ||
        !publicationId.trim(),
    ) ||
    new Set(posts.map(({ id }) => id)).size !== count
  ) {
    throw new Error("Queue probe post selection returned invalid identities");
  }
  return posts;
}

export function createQueueProbeJobs(posts, runId) {
  if (
    !Array.isArray(posts) ||
    posts.length === 0 ||
    typeof runId !== "string" ||
    !/^[a-zA-Z0-9-]{1,80}$/.test(runId)
  ) {
    throw new Error("Invalid queue probe job input");
  }
  return posts.map(({ id, publicationId }, index) => {
    if (
      typeof id !== "string" ||
      !UUID_PATTERN.test(id) ||
      typeof publicationId !== "string" ||
      !publicationId.trim()
    ) {
      throw new Error("Invalid queue probe post identity");
    }
    return {
      name: "index",
      data: {
        scope: "publication",
        publicationId,
        op: "upsert",
        doc: { entityType: "post", entityId: id, publicationId },
      },
      opts: {
        jobId: `readiness-${runId}-${index + 1}`,
        removeOnComplete: false,
        removeOnFail: false,
      },
    };
  });
}

export async function verifyQueueProbeIndex(pgPool, posts) {
  if (
    !pgPool ||
    typeof pgPool.query !== "function" ||
    !Array.isArray(posts) ||
    posts.length === 0
  ) {
    throw new Error("Invalid queue probe index verification input");
  }
  const { rows } = await pgPool.query(
    `SELECT requested.publication_id, requested.entity_id
       FROM unnest($1::text[], $2::text[]) AS requested(publication_id, entity_id)
      WHERE NOT EXISTS (
        SELECT 1
          FROM search_documents indexed
         WHERE indexed.publication_id = requested.publication_id
           AND indexed.entity_type = 'post'
           AND indexed.entity_id = requested.entity_id
      )`,
    [
      posts.map(({ publicationId }) => publicationId),
      posts.map(({ id }) => id),
    ],
  );
  if (!Array.isArray(rows)) {
    throw new Error("Invalid queue probe index verification result");
  }
  return rows;
}

function queueEventCounts(terminal, expected) {
  const counts = { completed: 0, failed: 0, missing: 0 };
  for (const { state } of terminal.values()) counts[state] += 1;
  counts.missing = expected - terminal.size;
  return counts;
}

function queueEventSamples(terminal, activeAt) {
  const waitSamplesMs = [];
  const serviceSamplesMs = [];
  for (const [jobId, result] of terminal) {
    if (result.state !== "completed") continue;
    const active = activeAt.get(jobId);
    const wait = active - result.enqueuedAt;
    const service = result.at - active;
    if (
      Number.isFinite(active) &&
      Number.isFinite(wait) &&
      wait >= 0 &&
      Number.isFinite(service) &&
      service >= 0
    ) {
      waitSamplesMs.push(wait);
      serviceSamplesMs.push(service);
    }
  }
  return { waitSamplesMs, serviceSamplesMs };
}

export async function runQueueProbe({
  queue,
  events,
  posts,
  runId,
  verifyIndex,
  enqueueTimeoutMs = 10_000,
  completionTimeoutMs = 60_000,
  cleanupTimeoutMs = 10_000,
}) {
  const jobs = createQueueProbeJobs(posts, runId);
  if (
    !queue ||
    typeof queue.addBulk !== "function" ||
    typeof queue.close !== "function" ||
    !events ||
    typeof events.on !== "function" ||
    typeof events.off !== "function" ||
    typeof events.waitUntilReady !== "function" ||
    typeof events.close !== "function" ||
    typeof verifyIndex !== "function"
  ) {
    throw new Error("Invalid queue probe runtime");
  }

  const jobIds = jobs.map(({ opts }) => opts.jobId);
  const jobIdSet = new Set(jobIds);
  const activeAt = new Map();
  const terminal = new Map();
  const cleanupErrors = [];
  let resolveEvents;
  let rejectEvents;
  const eventPromise = new Promise((resolve, reject) => {
    resolveEvents = resolve;
    rejectEvents = reject;
  });
  eventPromise.catch(() => {});
  let eventFailure;
  let enqueueAttempted = false;
  let enqueueSettlement;
  let enqueueStartedAt = null;
  let operationFailure;
  let returnResult;
  let jobCleanup = {
    status: "PASS",
    removedJobIds: [],
    unresolvedJobIds: [],
    activeJobIds: [],
    errors: [],
    teardownRequired: false,
  };

  const finishEvent = (jobId, state, payload) => {
    if (!jobIdSet.has(jobId) || terminal.has(jobId)) return;
    terminal.set(jobId, {
      state,
      at: performance.now(),
      enqueuedAt: enqueueStartedAt,
      reason: payload?.failedReason,
    });
    if (terminal.size === jobIds.length) resolveEvents();
  };
  const onActive = ({ jobId }) => {
    if (jobIdSet.has(jobId) && !activeAt.has(jobId)) {
      activeAt.set(jobId, performance.now());
    }
  };
  const onCompleted = (payload) =>
    finishEvent(payload?.jobId, "completed", payload);
  const onFailed = (payload) => finishEvent(payload?.jobId, "failed", payload);
  const onError = (error) => {
    eventFailure = error instanceof Error ? error : new Error(String(error));
    rejectEvents(eventFailure);
  };

  const listeners = [
    ["active", onActive],
    ["completed", onCompleted],
    ["failed", onFailed],
    ["error", onError],
  ];
  let elapsedMs = 0;
  try {
    for (const [name, listener] of listeners) events.on(name, listener);
    await withTimeout(
      events.waitUntilReady(),
      enqueueTimeoutMs,
      "Queue event stream readiness",
    );
    if (eventFailure) throw eventFailure;

    enqueueStartedAt = performance.now();
    enqueueAttempted = true;
    const addBulkPromise = Promise.resolve().then(() => queue.addBulk(jobs));
    enqueueSettlement = addBulkPromise.then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
    const enqueueResult = await withTimeout(
      enqueueSettlement,
      enqueueTimeoutMs,
      "Queue enqueue",
    );
    if (!enqueueResult.ok) throw enqueueResult.error;

    await withTimeout(
      eventPromise,
      completionTimeoutMs,
      "Queue completion events",
    );
    elapsedMs = performance.now() - enqueueStartedAt;
    const counts = queueEventCounts(terminal, jobs.length);
    const { waitSamplesMs, serviceSamplesMs } = queueEventSamples(
      terminal,
      activeAt,
    );
    const evaluated = evaluateQueueDrain({
      enqueued: jobs.length,
      counts,
      waitSamplesMs,
      serviceSamplesMs,
      elapsedMs,
    });
    const failures = [...evaluated.failures];
    if (counts.failed) {
      failures.push(
        ...[...terminal.values()]
          .filter(({ state }) => state === "failed")
          .map(
            ({ reason }) => `Queue job failed: ${reason || "unknown reason"}`,
          ),
      );
    }
    if (counts.completed === jobs.length && counts.failed === 0) {
      const missingIndexRows = await verifyIndex(posts);
      if (!Array.isArray(missingIndexRows)) {
        failures.push("Queue index verification returned invalid rows");
      } else if (missingIndexRows.length) {
        failures.push(
          `Queue index rows missing for ${missingIndexRows.length} completed posts`,
        );
      }
    }
    returnResult = {
      status: failures.length === 0 ? "PASS" : "FAIL",
      counts,
      waitSamplesMs,
      serviceSamplesMs,
      elapsedMs,
      failures,
    };
  } catch (error) {
    operationFailure = error instanceof Error ? error.message : String(error);
    elapsedMs =
      enqueueStartedAt === null ? 0 : performance.now() - enqueueStartedAt;
  } finally {
    for (const [name, listener] of listeners) {
      try {
        events.off(name, listener);
      } catch (error) {
        cleanupErrors.push(
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    if (enqueueAttempted) {
      try {
        await withTimeout(
          enqueueSettlement,
          cleanupTimeoutMs,
          "Queue enqueue cleanup settlement",
        );
        jobCleanup = await cleanupOwnedQueueJobs({
          queue,
          jobIds,
          timeoutMs: cleanupTimeoutMs,
        });
      } catch (error) {
        jobCleanup = {
          status: "FAIL",
          removedJobIds: [],
          unresolvedJobIds: jobIds,
          activeJobIds: [],
          errors: [error instanceof Error ? error.message : String(error)],
          teardownRequired: true,
        };
      }
    }

    for (const [name, close] of [
      ["Queue event stream cleanup", () => events.close()],
      ["Queue connection cleanup", () => queue.close()],
    ]) {
      try {
        await withTimeout(close(), cleanupTimeoutMs, name);
      } catch (error) {
        cleanupErrors.push(
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  const counts = queueEventCounts(terminal, jobs.length);
  const { waitSamplesMs, serviceSamplesMs } = queueEventSamples(
    terminal,
    activeAt,
  );
  const cleanup = {
    ...jobCleanup,
    status:
      jobCleanup.status === "PASS" && cleanupErrors.length === 0
        ? "PASS"
        : "FAIL",
    errors: [...jobCleanup.errors, ...cleanupErrors],
    teardownRequired: jobCleanup.teardownRequired || cleanupErrors.length > 0,
  };
  const failures = [
    ...(returnResult?.failures ?? []),
    ...(operationFailure ? [operationFailure] : []),
    ...cleanup.errors,
    ...(cleanup.unresolvedJobIds.length
      ? [
          `Unresolved run-owned queue jobs: ${cleanup.unresolvedJobIds.join(", ")}`,
        ]
      : []),
  ];
  return {
    status:
      returnResult?.status === "PASS" && cleanup.status === "PASS"
        ? "PASS"
        : "FAIL",
    counts: returnResult?.counts ?? counts,
    waitSamplesMs: returnResult?.waitSamplesMs ?? waitSamplesMs,
    serviceSamplesMs: returnResult?.serviceSamplesMs ?? serviceSamplesMs,
    elapsedMs: returnResult?.elapsedMs ?? elapsedMs,
    failures,
    cleanup,
  };
}

export function finalizePerfReport(report, cleanupErrors = []) {
  const errors = [...cleanupErrors];
  const cleanupInvalid = report.queueDrain?.cleanup?.status !== "PASS";
  return {
    ...report,
    ...(errors.length ? { cleanupErrors: errors } : {}),
    verdict: cleanupInvalid || errors.length ? "INVALID" : report.verdict,
  };
}

export function writePerfReport(filePath, report) {
  fs.writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
}
