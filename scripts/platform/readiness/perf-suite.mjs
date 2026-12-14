#!/usr/bin/env node
/**
 * M08-E03 Representative Hardware/Workload Load, Saturation, Stress & Soak Suite.
 *
 * Strictly loopback-only and disposable-only. Uses autocannon v8 over real TCP
 * through the target gateway/origin, plus optional PG16, Redis/BullMQ, and
 * Docker container RSS telemetry.
 */
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  DEFAULT_SLO_BUDGETS,
  WORKLOAD_PROFILES,
  buildExpectedPerfComposeTopology,
  collectHardwareProfile,
  evaluateMemoryDrift,
  resolveDockerRuntime,
  summarizeAutocannonResult,
  validateDisposableRedisUrl,
  validateDisposableDatabaseUrl,
  validateDatasetFloor,
  validateOwnedComposeTargets,
  validatePerfFixtureIdentity,
  validateLoopbackUrl,
  validateReadinessPort,
  withTimeout,
} from "./perf-profiles.mjs";
import {
  finalizePerfReport,
  runQueueDrainProbe,
  writePerfReport,
} from "./perf-queue-probe.mjs";
import {
  inspectDockerSocketOwner,
  resolveDockerCli,
} from "./docker-runtime.mjs";
import { inspectAndValidatePerfFixtureResources } from "./teardown-perf-fixture.mjs";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const autocannon = require("autocannon");
const CHILD_PROCESS_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 10_000;

function parseArgs(argv) {
  const opts = {
    profile: process.env.READINESS_PERF_PROFILE ?? "smoke",
    jsonOut: process.env.READINESS_PERF_JSON_OUT ?? "",
  };
  for (const arg of argv) {
    if (arg.startsWith("--profile="))
      opts.profile = arg.slice("--profile=".length);
    if (arg.startsWith("--json-out="))
      opts.jsonOut = arg.slice("--json-out=".length);
  }
  return opts;
}

const MAX_LATENCY_RESERVOIR = 50_000;

function runAutocannon({
  url,
  connections,
  duration,
  headers,
  requests,
  allowSelfSignedLoopback = false,
}) {
  return new Promise((resolve, reject) => {
    const latenciesMs = [];
    let seenResponses = 0;
    let watchdog;
    let instance;
    let settled = false;

    const opts = {
      url,
      connections,
      duration,
      headers,
      requests,
      timeout: 10,
      renderProgressBar: false,
      ...(allowSelfSignedLoopback
        ? { tlsOptions: { rejectUnauthorized: false } }
        : {}),
    };

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      callback(value);
    };
    instance = autocannon(opts, (err, result) => {
      if (err) return finish(reject, err);
      finish(resolve, { result, latenciesMs });
    });
    watchdog = setTimeout(
      () => {
        instance.stop();
        finish(reject, new Error(`Autocannon run exceeded ${duration + 15}s`));
      },
      (duration + 15) * 1000,
    );
    instance.on("error", (err) => finish(reject, err));

    instance.on("response", (_client, statusCode, _resBytes, responseTime) => {
      if (
        Number.isInteger(statusCode) &&
        Number.isFinite(responseTime) &&
        responseTime >= 0
      ) {
        seenResponses += 1;
        if (latenciesMs.length < MAX_LATENCY_RESERVOIR) {
          latenciesMs.push(responseTime);
        } else {
          const idx = Math.floor(Math.random() * seenResponses);
          if (idx < MAX_LATENCY_RESERVOIR) latenciesMs[idx] = responseTime;
        }
      }
    });
  });
}

function parseMemUsageMb(memStr) {
  const first =
    String(memStr ?? "")
      .split("/")[0]
      ?.trim() ?? "";
  const match = /^([\d.]+)\s*(B|KiB|MiB|GiB|kB|MB|GB)$/i.exec(first);
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit === "b") return val / (1024 * 1024);
  if (unit === "kib" || unit === "kb") return val / 1024;
  if (unit === "mib" || unit === "mb") return val;
  if (unit === "gib" || unit === "gb") return val * 1024;
  return null;
}

async function sampleProcessRss(
  composeProject,
  ownedContainers,
  dockerRuntime,
) {
  const { stdout } = await dockerRuntime.runDocker(
    [
      "stats",
      "--no-stream",
      "--format",
      "{{.ID}}\t{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}",
      "--filter",
      `label=com.docker.compose.project=${composeProject}`,
    ],
    { timeout: CHILD_PROCESS_TIMEOUT_MS },
  );
  const samples = [];
  const seen = new Set();
  const capturedAtMs = Date.now();
  for (const line of stdout.trim().split("\n")) {
    if (!line) continue;
    const [id, name, memUsage, cpuPerc] = line.split("\t");
    const rssMb = parseMemUsageMb(memUsage);
    const cpuPercent = Number.parseFloat(cpuPerc?.replace(/%$/, "") ?? "");
    const matches = ownedContainers.filter((item) =>
      item.Id.startsWith(id ?? ""),
    );
    const container = matches[0];
    if (
      !id ||
      !name ||
      matches.length !== 1 ||
      !container ||
      rssMb === null ||
      !Number.isFinite(cpuPercent) ||
      cpuPercent < 0
    ) {
      throw new Error("Invalid Docker RSS telemetry");
    }
    if (container.Name.replace(/^\//, "") !== name) {
      throw new Error("Docker RSS telemetry container identity mismatch");
    }
    seen.add(container.Id);
    samples.push({
      id,
      service: container.Name,
      rssMb: Number(rssMb.toFixed(2)),
      cpuPercent,
      atMs: capturedAtMs,
    });
  }
  if (ownedContainers.some((container) => !seen.has(container.Id))) {
    throw new Error(
      "Missing Docker RSS telemetry for an owned project container",
    );
  }
  return samples;
}

async function inspectOwnedComposeTargets({
  dockerRuntime,
  composeProject,
  fixtureId,
  targets,
  expectedServices,
  requiredServices,
}) {
  validatePerfFixtureIdentity({ fixtureId, composeProject });
  const { stdout: idsOutput } = await withTimeout(
    dockerRuntime.runDocker(
      [
        "ps",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${composeProject}`,
      ],
      { timeout: CHILD_PROCESS_TIMEOUT_MS },
    ),
    CHILD_PROCESS_TIMEOUT_MS + 1000,
    "Docker project inspection",
  );
  const ids = idsOutput.trim().split(/\s+/).filter(Boolean);
  if (ids.length === 0)
    throw new Error(
      "No running containers found for the disposable Compose project",
    );
  const { stdout: inspectOutput } = await withTimeout(
    dockerRuntime.runDocker(["inspect", ...ids], {
      timeout: CHILD_PROCESS_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    }),
    CHILD_PROCESS_TIMEOUT_MS + 1000,
    "Docker container inspection",
  );
  const containers = JSON.parse(inspectOutput);
  validateOwnedComposeTargets({
    fixtureId,
    composeProject,
    containers,
    targets,
    expectedServices,
    requiredServices,
  });
  return containers;
}

function dockerTarget(service, url, containerPort) {
  return {
    service,
    host: url.hostname,
    port: url.port,
    containerPort,
  };
}

async function main() {
  if (process.env.READINESS_PERF_CONFIRM !== "isolated-local-fixture") {
    throw new Error(
      "Set READINESS_PERF_CONFIRM=isolated-local-fixture to run M08-E03 benchmarks",
    );
  }
  const opts = parseArgs(process.argv.slice(2));
  const profile = WORKLOAD_PROFILES[opts.profile];
  if (!profile) {
    throw new Error(
      `Unknown profile '${opts.profile}'. Expected one of: ${Object.keys(WORKLOAD_PROFILES).join(", ")}`,
    );
  }

  const fixtureId = process.env.READINESS_PERF_FIXTURE_ID?.trim() ?? "";
  const composeProject = process.env.READINESS_COMPOSE_PROJECT?.trim() ?? "";
  validatePerfFixtureIdentity({ fixtureId, composeProject });
  const originRaw = process.env.READINESS_ORIGIN?.trim() ?? "";
  if (!originRaw)
    throw new Error("READINESS_ORIGIN is required for the owned fixture");
  const originUrl = validateLoopbackUrl(originRaw);
  const origin = originUrl.origin;
  const tlsPort = validateReadinessPort(
    originUrl.port,
    "READINESS_ORIGIN port",
  );
  const postgresPort = validateReadinessPort(
    process.env.READINESS_PG_PORT ?? "",
    "READINESS_PG_PORT",
  );
  const redisPort = validateReadinessPort(
    process.env.READINESS_REDIS_PORT ?? "",
    "READINESS_REDIS_PORT",
  );
  if (new Set([tlsPort, postgresPort, redisPort]).size !== 3) {
    throw new Error(
      "Readiness TLS, PostgreSQL, and Redis ports must be unique",
    );
  }
  const expectedComposeServices = buildExpectedPerfComposeTopology({
    fixtureId,
    composeProject,
    tlsPort,
    postgresPort,
    redisPort,
    readinessDir: process.env.READINESS_DIR?.trim() ?? "",
  });
  const allowSelfSignedLoopback =
    originUrl.protocol === "https:" &&
    process.env.READINESS_ALLOW_LOCALHOST_TLS === "1";

  if ((process.env.READINESS_PERF_PIDS ?? "").trim()) {
    throw new Error(
      "READINESS_PERF_PIDS is unsupported; only owned Compose container telemetry is allowed",
    );
  }
  const dockerBinary = await resolveDockerCli();
  const dockerRuntime = await resolveDockerRuntime({
    env: process.env,
    dockerBinary,
    dockerCliResolver: resolveDockerCli,
    execFileAsync,
    ownerResolver: inspectDockerSocketOwner,
  });
  const ownedContainers = await inspectOwnedComposeTargets({
    dockerRuntime,
    composeProject,
    fixtureId,
    targets: [
      dockerTarget("gateway", originUrl, 8443),
      {
        service: "postgres",
        host: "127.0.0.1",
        port: postgresPort,
        containerPort: 5432,
      },
      {
        service: "redis",
        host: "127.0.0.1",
        port: redisPort,
        containerPort: 6379,
      },
    ],
    expectedServices: expectedComposeServices,
    requiredServices: ["api", "worker", "web", "crm"],
  });
  await inspectAndValidatePerfFixtureResources({
    dockerRuntime,
    fixtureId,
    composeProject,
    readinessDir: process.env.READINESS_DIR?.trim() ?? "",
    tlsPort,
    postgresPort,
    redisPort,
  });
  const expectedServices = ownedContainers.map((container) => container.Name);
  const databaseUrl = process.env.DATABASE_URL?.trim() || "";
  if (!databaseUrl)
    throw new Error("DATABASE_URL is required for the owned fixture");
  validateDisposableDatabaseUrl(databaseUrl, {
    fixtureId,
    expectedPort: postgresPort,
  });
  const redisUrl = process.env.REDIS_URL?.trim() || "";
  if (!redisUrl) throw new Error("REDIS_URL is required for the owned fixture");
  validateDisposableRedisUrl(redisUrl, { expectedPort: redisPort });
  const crmOriginRaw = process.env.READINESS_CRM_ORIGIN?.trim() ?? "";
  const crmUrl = validateLoopbackUrl(crmOriginRaw);
  if (crmUrl.origin !== origin) {
    throw new Error("CRM workload must use the owned loopback gateway origin");
  }
  const crmToken = process.env.READINESS_CRM_TOKEN?.trim() ?? "";
  const crmTenant = process.env.READINESS_CRM_TENANT?.trim() ?? "";
  if (!crmToken || !crmTenant) {
    throw new Error(
      "READINESS_CRM_TOKEN and READINESS_CRM_TENANT are required",
    );
  }

  let pgPool = null;
  let pgMeta;
  let report;
  let runError;
  const finalizationErrors = [];
  try {
    const { Pool } = await import("pg");
    pgPool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      connectionTimeoutMillis: 5000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
    });
    const ver = await pgPool.query(
      "SELECT current_setting('server_version_num')::int AS ver",
    );
    const pgVersion = ver.rows[0]?.ver;
    if (!Number.isSafeInteger(pgVersion) || pgVersion < 160000) {
      throw new Error(
        "M08-E03 disposable fixture requires PostgreSQL 16 or later",
      );
    }
    const counts = await pgPool.query(
      "SELECT (SELECT count(*)::int FROM posts) AS posts, (SELECT count(*)::int FROM posts WHERE slug LIKE 'readiness-perf-%') AS perf_posts, (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections",
    );
    const dbCounts = counts.rows[0];
    if (
      !dbCounts ||
      ["posts", "perf_posts", "users", "connections"].some(
        (key) => !Number.isSafeInteger(dbCounts[key]) || dbCounts[key] < 0,
      )
    ) {
      throw new Error("Invalid PostgreSQL dataset or connection telemetry");
    }
    const dataset = {
      posts: dbCounts.posts,
      perfPosts: dbCounts.perf_posts,
      users: dbCounts.users,
    };
    validateDatasetFloor({ posts: dataset.perfPosts }, profile);
    pgMeta = {
      pgVersion,
      dataset,
      pgConnectionsBefore: dbCounts.connections,
      pgConnectionsAfter: null,
    };

    // Preflight & extract sample post slug + optional admin cookie
    const healthProbe = await fetch(`${origin}/health/live`, {
      signal: AbortSignal.timeout(5000),
    });
    if (healthProbe.status !== 200) {
      throw new Error(
        `Preflight /health/live failed with HTTP ${healthProbe.status}`,
      );
    }
    const postsProbe = await fetch(`${origin}/api/content/v1/posts?limit=15`, {
      signal: AbortSignal.timeout(5000),
    });
    if (postsProbe.status !== 200) {
      throw new Error(
        `Preflight /api/content/v1/posts failed with HTTP ${postsProbe.status}`,
      );
    }
    const postsBody = await postsProbe.json();
    const firstSlug = postsBody?.posts?.[0]?.slug ?? null;
    if (typeof firstSlug !== "string" || firstSlug.trim().length === 0) {
      throw new Error(
        "Preflight posts response did not contain a usable sample slug",
      );
    }

    const adminEmail = process.env.READINESS_ADMIN_EMAIL?.trim() ?? "";
    const adminPassword = process.env.READINESS_ADMIN_PASSWORD?.trim() ?? "";
    if (Boolean(adminEmail) !== Boolean(adminPassword)) {
      throw new Error(
        "READINESS_ADMIN_EMAIL and READINESS_ADMIN_PASSWORD must be set together",
      );
    }
    let adminCookie = "";
    if (adminEmail && adminPassword) {
      const loginRes = await fetch(`${origin}/api/admin/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({
          email: adminEmail,
          password: adminPassword,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (loginRes.status !== 200) {
        throw new Error(
          `Admin preflight login failed with HTTP ${loginRes.status}`,
        );
      }
      adminCookie =
        (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      if (!adminCookie) {
        throw new Error(
          "Admin preflight login did not return a session cookie",
        );
      }
    }

    const hardwareProfile = collectHardwareProfile({
      topology: `owned-compose:${composeProject}`,
      pgVersion: pgMeta.pgVersion,
      dataset: pgMeta.dataset,
      replicas: ownedContainers.reduce((replicas, container) => {
        const service = container.Config.Labels["com.docker.compose.service"];
        replicas[service] = (replicas[service] ?? 0) + 1;
        return replicas;
      }, {}),
    });

    const saturationResults = [];
    for (const connections of profile.saturationConnections) {
      for (const target of [
        {
          name: "health-live",
          path: "/health/live",
          budget: DEFAULT_SLO_BUDGETS.healthLive,
        },
        {
          name: "content-posts-list",
          path: "/api/content/v1/posts?limit=15",
          budget: DEFAULT_SLO_BUDGETS.contentPostsList,
        },
      ]) {
        const { result, latenciesMs } = await runAutocannon({
          url: `${origin}${target.path}`,
          connections,
          duration: profile.saturationDurationSeconds,
          allowSelfSignedLoopback,
        });
        saturationResults.push(
          summarizeAutocannonResult({
            name: target.name,
            phase: `saturation-c${connections}`,
            connections,
            durationSeconds: profile.saturationDurationSeconds,
            result,
            latenciesMs,
            budget: target.budget,
          }),
        );
      }
    }

    const loadScenarios = [
      {
        name: "content-posts-list",
        url: `${origin}/api/content/v1/posts?limit=15`,
        headers: { Origin: origin },
        budget: DEFAULT_SLO_BUDGETS.contentPostsList,
      },
      {
        name: "content-post-detail",
        url: `${origin}/api/content/v1/posts/${encodeURIComponent(firstSlug)}`,
        headers: { Origin: origin },
        budget: DEFAULT_SLO_BUDGETS.contentPostDetail,
      },
      ...(adminCookie
        ? [
            {
              name: "admin-posts-list",
              url: `${origin}/api/admin/v1/posts?limit=15`,
              headers: { Origin: origin, Cookie: adminCookie },
              budget: DEFAULT_SLO_BUDGETS.adminPostsList,
            },
          ]
        : []),
      {
        name: "ssr-home-en",
        url: `${origin}/`,
        headers: { Origin: origin },
        budget: DEFAULT_SLO_BUDGETS.ssrHomeEn,
      },
      {
        name: "ssr-home-ar",
        url: `${origin}/ar`,
        headers: { Origin: origin },
        budget: DEFAULT_SLO_BUDGETS.ssrHomeAr,
      },
      {
        name: "search-rate-limited",
        url: `${origin}/api/content/v1/search?q=readiness`,
        headers: { Origin: origin },
        budget: DEFAULT_SLO_BUDGETS.searchRateLimited,
      },
    ];

    loadScenarios.push({
      name: "crm-customers",
      url: new URL("/crm/customers", crmUrl).toString(),
      headers: {
        Authorization: `Bearer ${crmToken}`,
        "x-tenant-id": crmTenant,
      },
      budget: DEFAULT_SLO_BUDGETS.crmRoute,
    });

    const loadResults = [];
    for (const scenario of loadScenarios) {
      const { result, latenciesMs } = await runAutocannon({
        url: scenario.url,
        connections: profile.loadConnections,
        duration: profile.loadDurationSeconds,
        headers: scenario.headers,
        allowSelfSignedLoopback,
      });
      loadResults.push(
        summarizeAutocannonResult({
          name: scenario.name,
          phase: "load",
          connections: profile.loadConnections,
          durationSeconds: profile.loadDurationSeconds,
          result,
          latenciesMs,
          budget: scenario.budget,
        }),
      );
    }

    // Sustained soak phase + RSS sampling from verified project containers only.
    const memorySnapshots = await sampleProcessRss(
      composeProject,
      ownedContainers,
      dockerRuntime,
    );
    const soakRequests = [
      { method: "GET", path: "/api/content/v1/posts?limit=15" },
      { method: "GET", path: "/health/live" },
      { method: "GET", path: "/" },
      { method: "GET", path: "/ar" },
    ];
    let soakSamplingActive = true;
    const sampler = (async () => {
      while (soakSamplingActive) {
        await sleep(5000);
        if (!soakSamplingActive) break;
        memorySnapshots.push(
          ...(await sampleProcessRss(
            composeProject,
            ownedContainers,
            dockerRuntime,
          )),
        );
      }
    })();

    let soakRun;
    try {
      soakRun = await runAutocannon({
        url: origin,
        connections: profile.soakConnections,
        duration: profile.soakDurationSeconds,
        requests: soakRequests,
        allowSelfSignedLoopback,
      });
    } finally {
      soakSamplingActive = false;
      await withTimeout(
        sampler,
        CHILD_PROCESS_TIMEOUT_MS + 1000,
        "RSS sampler cleanup",
      );
    }
    memorySnapshots.push(
      ...(await sampleProcessRss(
        composeProject,
        ownedContainers,
        dockerRuntime,
      )),
    );

    const soakResult = summarizeAutocannonResult({
      name: "mixed-workload-soak",
      phase: "soak",
      connections: profile.soakConnections,
      durationSeconds: profile.soakDurationSeconds,
      result: soakRun.result,
      latenciesMs: soakRun.latenciesMs,
      budget: {
        p95Ms: 750,
        p99Ms: 1500,
        maxServerErrorRate: DEFAULT_SLO_BUDGETS.soakMemory.maxServerErrorRate,
        maxTransportErrorRate:
          DEFAULT_SLO_BUDGETS.soakMemory.maxTransportErrorRate,
        allowRateLimit429: false,
        minSuccess2xx: 1,
      },
    });
    const memoryTelemetry = evaluateMemoryDrift(
      memorySnapshots,
      DEFAULT_SLO_BUDGETS.soakMemory.maxRssGrowthMb,
      expectedServices,
    );

    const queueDrain = await runQueueDrainProbe({
      pgPool,
      readinessDir: process.env.READINESS_DIR?.trim() ?? "",
      redisUrl,
      count: profile.queueBurstJobs,
      tlsPort,
      postgresPort,
      redisPort,
      dockerBinary,
      dockerContext: dockerRuntime.contextName,
      dockerEndpoint: dockerRuntime.endpoint,
      dockerEngineId: dockerRuntime.engineId,
      fixtureId,
      composeProject,
    });

    const after = await pgPool.query(
      "SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections",
    );
    const pgConnectionsAfter = after.rows[0]?.connections;
    if (!Number.isSafeInteger(pgConnectionsAfter) || pgConnectionsAfter < 0) {
      throw new Error("Invalid PostgreSQL connection telemetry after workload");
    }
    pgMeta.pgConnectionsAfter = pgConnectionsAfter;

    const allResults = [...saturationResults, ...loadResults, soakResult];
    const overallPass =
      allResults.every((result) => result.status === "PASS") &&
      memoryTelemetry.status === "PASS" &&
      queueDrain.status === "PASS";
    const cleanupInvalid = queueDrain.cleanup?.status !== "PASS";

    report = {
      profile: profile.name,
      origin,
      docker: {
        cliPath: dockerBinary,
        context: dockerRuntime.contextName,
        endpoint: dockerRuntime.endpoint,
        engineId: dockerRuntime.engineId,
      },
      hardwareProfile,
      pgConnections: {
        before: pgMeta.pgConnectionsBefore,
        after: pgMeta.pgConnectionsAfter,
      },
      saturationCurve: saturationResults,
      loadResults,
      scenariosNotRun: adminCookie
        ? []
        : ["admin-posts-list (credentials absent)"],
      soakResult,
      memoryTelemetry,
      queueDrain,
      verdict: cleanupInvalid
        ? "INVALID"
        : overallPass
          ? "RESTRICTED_PASS"
          : "FAIL",
      acceptanceStatus: "NOT_ACCEPTANCE_EVIDENCE",
      acceptanceGaps: [
        "startup latency",
        "migration latency",
        "failure-injection workloads",
        "owner-approved CPU and absolute RSS budgets",
        "independent staging review and immutable evidence",
      ],
    };
  } catch (error) {
    runError = error;
  } finally {
    if (pgPool) {
      try {
        await withTimeout(
          pgPool.end(),
          CLEANUP_TIMEOUT_MS,
          "PostgreSQL pool cleanup",
        );
      } catch (error) {
        finalizationErrors.push(
          `PostgreSQL pool cleanup failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
  if (runError) {
    const message =
      runError instanceof Error ? runError.message : String(runError);
    throw new Error(
      [message, ...finalizationErrors].filter(Boolean).join("; "),
    );
  }
  if (!report) throw new Error("Performance report was not produced");

  report = finalizePerfReport(report, finalizationErrors);
  if (opts.jsonOut) {
    try {
      writePerfReport(opts.jsonOut, report);
    } catch (error) {
      report = finalizePerfReport(report, [
        ...finalizationErrors,
        `JSON report write failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ]);
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.verdict !== "RESTRICTED_PASS") process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
