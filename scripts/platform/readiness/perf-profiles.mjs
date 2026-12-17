import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const READINESS_DIR = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_LOCALHOST_HOSTS = new Set(["127.0.0.1", "[::1]"]);
const DOCKER_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const MIN_HTTP_SAMPLES = 50;
const MIN_MEMORY_SAMPLES = 3;
const MIN_QUEUE_SAMPLES = 50;
const DOCKER_SELECTION_ENV = [
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION",
  "DOCKER_CONFIG",
];

export const WORKLOAD_PROFILES = Object.freeze({
  smoke: {
    name: "m08-e03-smoke-v1",
    description:
      "Bounded smoke load, saturation ramp, and short soak on disclosed local hardware.",
    saturationConnections: [10, 25, 50],
    saturationDurationSeconds: 5,
    loadDurationSeconds: 5,
    loadConnections: 10,
    soakDurationSeconds: 15,
    soakConnections: 12,
    queueBurstJobs: 50,
    datasetFloor: { posts: 100 },
  },
  standard: {
    name: "m08-e03-standard-v1",
    description:
      "Representative M08-E03 load, concurrency saturation (c=10/50/100), stress, and 60s soak.",
    saturationConnections: [10, 50, 100],
    saturationDurationSeconds: 10,
    loadDurationSeconds: 15,
    loadConnections: 16,
    soakDurationSeconds: 60,
    soakConnections: 16,
    queueBurstJobs: 200,
    datasetFloor: { posts: 800 },
  },
  extended: {
    name: "m08-e03-extended-soak-v1",
    description:
      "Extended 600s sustained soak with c=10/50/100 saturation curve and 500-job queue drain.",
    saturationConnections: [10, 50, 100],
    saturationDurationSeconds: 15,
    loadDurationSeconds: 30,
    loadConnections: 20,
    soakDurationSeconds: 600,
    soakConnections: 20,
    queueBurstJobs: 500,
    datasetFloor: { posts: 800 },
  },
});

export const DEFAULT_SLO_BUDGETS = Object.freeze({
  healthLive: {
    p95Ms: 60,
    p99Ms: 150,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: false,
    minSuccess2xx: 1,
  },
  contentPostsList: {
    p95Ms: 250,
    p99Ms: 500,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: false,
    minSuccess2xx: 1,
  },
  contentPostDetail: {
    p95Ms: 200,
    p99Ms: 450,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: false,
    minSuccess2xx: 1,
  },
  adminPostsList: {
    p95Ms: 250,
    p99Ms: 500,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: false,
    minSuccess2xx: 1,
  },
  ssrHomeEn: {
    p95Ms: 750,
    p99Ms: 1500,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: false,
    minSuccess2xx: 1,
  },
  ssrHomeAr: {
    p95Ms: 750,
    p99Ms: 1500,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: false,
    minSuccess2xx: 1,
  },
  searchRateLimited: {
    p95Ms: 250,
    p99Ms: 500,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: true,
    minSuccess2xx: 1,
  },
  crmRoute: {
    p95Ms: 250,
    p99Ms: 500,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
    allowRateLimit429: false,
    minSuccess2xx: 1,
  },
  queueDrain: {
    p95WaitMs: 5000,
    p95ServiceMs: 1000,
    maxFailedJobs: 0,
    maxMissingJobs: 0,
  },
  soakMemory: {
    maxRssGrowthMb: 256,
    maxServerErrorRate: 0,
    maxTransportErrorRate: 0,
  },
});

export function validateDockerSelectionEnvironment(env = {}) {
  for (const name of DOCKER_SELECTION_ENV) {
    if (Object.hasOwn(env, name) && env[name] !== undefined) {
      throw new Error(`Refusing Docker environment override ${name}`);
    }
  }
  return true;
}

export function parseDockerSocketOwners(output, socketPath) {
  const owners = [];
  let record = {};
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (!line) continue;
    const field = line[0];
    const value = line.slice(1);
    if (field === "p") {
      if (record.socketPath === socketPath) owners.push(record);
      record = { pid: Number(value) };
    } else if (field === "c") {
      record.command = value;
    } else if (field === "u") {
      record.uid = Number(value);
    } else if (field === "n") {
      record.socketPath = value;
    }
  }
  if (record.socketPath === socketPath) owners.push(record);
  return [
    ...new Map(
      owners
        .filter(
          (owner) =>
            Number.isSafeInteger(owner.pid) &&
            owner.pid > 0 &&
            Number.isSafeInteger(owner.uid) &&
            typeof owner.command === "string" &&
            owner.command.length > 0,
        )
        .map((owner) => [owner.pid, owner]),
    ).values(),
  ];
}

function validateDockerSocketEndpoint(
  endpoint,
  endpointConfig,
  platform,
  homeDir,
) {
  if (
    !endpointConfig ||
    endpointConfig.SkipTLSVerify ||
    endpointConfig.CACert ||
    endpointConfig.Cert ||
    endpointConfig.Key
  ) {
    throw new Error("Refusing Docker context with ambiguous TLS configuration");
  }
  let endpointUrl;
  try {
    endpointUrl = new URL(endpoint);
  } catch {
    throw new Error("Invalid Docker endpoint");
  }
  if (
    endpointUrl.protocol !== "unix:" ||
    endpointUrl.host !== "" ||
    endpointUrl.search ||
    endpointUrl.hash
  ) {
    throw new Error(
      "Refusing non-local Docker endpoint; local Docker socket required",
    );
  }
  let socketPath;
  try {
    socketPath = decodeURIComponent(endpointUrl.pathname);
  } catch {
    throw new Error("Invalid Docker socket path");
  }
  const home = String(homeDir ?? "").replace(/\/+$/, "");
  const allowedSockets =
    platform === "darwin"
      ? [`${home}/.docker/run/docker.sock`]
      : platform === "linux"
        ? ["/var/run/docker.sock", `${home}/.docker/run/docker.sock`]
        : [];
  if (!allowedSockets.includes(socketPath)) {
    throw new Error(
      "Refusing Docker endpoint outside an approved local Docker socket",
    );
  }
  return socketPath;
}

export function validateDockerRuntimeIdentity({
  contextName,
  endpoint,
  endpointConfig = {},
  socketOwner,
  expectedEngineId,
  actualEngineId,
  platform = process.platform,
  homeDir = os.homedir(),
  uid = process.getuid?.(),
}) {
  if (
    typeof contextName !== "string" ||
    !/^[A-Za-z0-9_.-]+$/.test(contextName)
  ) {
    throw new Error("Invalid or ambiguous Docker context identity");
  }
  const socketPath = validateDockerSocketEndpoint(
    endpoint,
    endpointConfig,
    platform,
    homeDir,
  );
  const home = String(homeDir ?? "").replace(/\/+$/, "");
  if (
    !socketOwner ||
    socketOwner.socketPath !== socketPath ||
    !Number.isSafeInteger(socketOwner.pid) ||
    socketOwner.pid <= 0 ||
    !Number.isSafeInteger(socketOwner.uid) ||
    typeof socketOwner.command !== "string" ||
    typeof socketOwner.executable !== "string"
  ) {
    throw new Error("Unable to verify local Docker socket owner");
  }
  if (platform === "darwin") {
    const allowedExecutables = [
      "/Applications/Docker.app/Contents/MacOS/com.docker.backend",
      `${home}/Applications/Docker.app/Contents/MacOS/com.docker.backend`,
    ];
    if (
      socketOwner.command !== "com.docker.backend" ||
      !allowedExecutables.includes(socketOwner.executable) ||
      socketOwner.uid !== uid ||
      socketOwner.codeSignatureValid !== true ||
      socketOwner.teamIdentifier !== "9BNSXJN65R"
    ) {
      throw new Error("Unverified local Docker socket owner");
    }
  } else if (platform === "linux") {
    if (
      socketOwner.command !== "dockerd" ||
      !["/usr/bin/dockerd", "/usr/local/bin/dockerd"].includes(
        socketOwner.executable,
      ) ||
      socketOwner.uid !== 0 ||
      socketOwner.executableUid !== 0 ||
      !Number.isSafeInteger(socketOwner.executableMode) ||
      (socketOwner.executableMode & 0o022) !== 0
    ) {
      throw new Error("Unverified local Docker socket owner");
    }
  } else {
    throw new Error(
      "Unsupported platform for local Docker daemon verification",
    );
  }
  if (
    typeof expectedEngineId !== "string" ||
    !expectedEngineId.trim() ||
    typeof actualEngineId !== "string" ||
    !actualEngineId.trim()
  ) {
    throw new Error("An approved Docker Engine ID is required");
  }
  if (actualEngineId.trim() !== expectedEngineId.trim()) {
    throw new Error("Docker Engine ID mismatch");
  }
  return {
    contextName,
    endpoint,
    socketPath,
    engineId: actualEngineId.trim(),
  };
}

export async function resolveDockerRuntime({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  uid = process.getuid?.(),
  approvedEngineId = env.READINESS_APPROVED_DOCKER_ENGINE_ID,
  dockerBinary,
  dockerCliResolver,
  execFileAsync,
  ownerResolver,
}) {
  validateDockerSelectionEnvironment(env);
  if (typeof approvedEngineId !== "string" || !approvedEngineId.trim()) {
    throw new Error(
      "READINESS_APPROVED_DOCKER_ENGINE_ID must contain the owner-approved local Engine ID",
    );
  }
  if (
    typeof dockerBinary !== "string" ||
    !dockerBinary.startsWith("/") ||
    typeof dockerCliResolver !== "function" ||
    typeof execFileAsync !== "function" ||
    typeof ownerResolver !== "function"
  ) {
    throw new Error("Docker runtime verification is unavailable");
  }
  const dockerEnv = {};
  for (const name of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
  ]) {
    if (typeof env[name] === "string") dockerEnv[name] = env[name];
  }
  dockerEnv.HOME = homeDir;
  dockerEnv.PATH ??= "/usr/bin:/bin";
  const options = { env: dockerEnv, timeout: 10_000 };
  const verifyDockerCliIdentity = async () => {
    const resolvedBinary = await dockerCliResolver({
      pathValue: dockerEnv.PATH,
      platform,
      homeDir,
      uid,
      exec: execFileAsync,
    });
    if (resolvedBinary !== dockerBinary) {
      throw new Error("Docker CLI identity drift");
    }
  };
  const readActiveContext = async () => {
    const { stdout: contextOutput } = await execFileAsync(
      dockerBinary,
      ["context", "show"],
      options,
    );
    const contextName = String(contextOutput ?? "").trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(contextName)) {
      throw new Error("Invalid or ambiguous Docker context identity");
    }
    const { stdout: inspectOutput } = await execFileAsync(
      dockerBinary,
      ["context", "inspect", contextName],
      options,
    );
    let contextInfo;
    try {
      const contexts = JSON.parse(inspectOutput);
      if (!Array.isArray(contexts) || contexts.length !== 1) {
        throw new Error("Docker context inspection was ambiguous");
      }
      contextInfo = contexts[0];
    } catch {
      throw new Error("Unable to verify active Docker context metadata");
    }
    if (contextInfo.Name !== contextName) {
      throw new Error("Active Docker context identity mismatch");
    }
    const endpointConfig = contextInfo.Endpoints?.docker;
    const endpoint = endpointConfig?.Host;
    const socketPath = validateDockerSocketEndpoint(
      endpoint,
      endpointConfig,
      platform,
      homeDir,
    );
    return { contextName, endpoint, endpointConfig, socketPath };
  };
  await verifyDockerCliIdentity();
  const { contextName, endpoint, endpointConfig, socketPath } =
    await readActiveContext();
  const dockerArgs = (args) => {
    if (
      !Array.isArray(args) ||
      args.length === 0 ||
      args.some((arg) => typeof arg !== "string") ||
      args.some((arg) =>
        ["--context", "--host", "-H", "--config"].some(
          (option) => arg === option || arg.startsWith(`${option}=`),
        ),
      )
    ) {
      throw new Error("Invalid pinned Docker command");
    }
    return ["--host", endpoint, ...args];
  };
  const verifyDaemonIdentity = async () => {
    await verifyDockerCliIdentity();
    const currentContext = await readActiveContext();
    if (
      currentContext.contextName !== contextName ||
      currentContext.endpoint !== endpoint ||
      currentContext.socketPath !== socketPath
    ) {
      throw new Error("Docker context or endpoint identity drift");
    }
    const currentSocketOwner = await ownerResolver(socketPath, {
      env: dockerEnv,
    });
    const { stdout: engineOutput } = await execFileAsync(
      dockerBinary,
      ["--host", endpoint, "info", "--format", "{{.ID}}"],
      options,
    );
    return validateDockerRuntimeIdentity({
      contextName,
      endpoint,
      endpointConfig,
      socketOwner: currentSocketOwner,
      expectedEngineId: approvedEngineId,
      actualEngineId: String(engineOutput ?? "").trim(),
      platform,
      homeDir,
      uid,
    });
  };
  const identity = await verifyDaemonIdentity();
  const runDocker = async (args, callOptions = {}) => {
    const pinnedArgs = dockerArgs(args);
    await verifyDaemonIdentity();
    return execFileAsync(dockerBinary, pinnedArgs, {
      ...callOptions,
      env: options.env,
    });
  };
  return { ...identity, runDocker };
}

export function validateDatasetFloor(dataset, profile) {
  if (
    !dataset ||
    typeof dataset !== "object" ||
    !profile?.datasetFloor ||
    typeof profile.datasetFloor !== "object"
  ) {
    throw new Error("Invalid dataset telemetry");
  }
  for (const [key, minimum] of Object.entries(profile.datasetFloor)) {
    const value = dataset[key];
    if (
      !Number.isSafeInteger(value) ||
      value < 0 ||
      !Number.isSafeInteger(minimum) ||
      minimum < 0
    ) {
      throw new Error(`Invalid dataset telemetry for ${key}`);
    }
    if (value < minimum) {
      throw new Error(`Dataset ${key} ${value} below ${minimum}`);
    }
  }
  return true;
}

export async function cleanupOwnedQueueJobs({
  queue,
  jobIds,
  timeoutMs = 10_000,
  pollIntervalMs = 100,
}) {
  const ids = [...new Set(jobIds ?? [])];
  if (
    !queue ||
    typeof queue.getJob !== "function" ||
    ids.some((id) => typeof id !== "string" || !id) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(pollIntervalMs) ||
    pollIntervalMs <= 0
  ) {
    return {
      status: "FAIL",
      removedJobIds: [],
      unresolvedJobIds: ids,
      activeJobIds: [],
      errors: ["Invalid owned queue cleanup input"],
      teardownRequired: true,
    };
  }
  const deadline = Date.now() + timeoutMs;
  const unresolved = new Set(ids);
  const errors = new Set();
  // A partial poll must not erase the last confirmed state of other jobs.
  const active = new Set();
  while (unresolved.size > 0 && Date.now() < deadline) {
    for (const id of unresolved) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      try {
        const job = await withTimeout(
          queue.getJob(id),
          remainingMs,
          `Queue job ${id} lookup`,
        );
        if (!job) {
          active.delete(id);
          unresolved.delete(id);
          continue;
        }
        const state = await withTimeout(
          job.getState(),
          deadline - Date.now(),
          `Queue job ${id} state`,
        );
        if (state === "active") {
          active.add(id);
          continue;
        }
        active.delete(id);
        await withTimeout(
          job.remove(),
          deadline - Date.now(),
          `Queue job ${id} removal`,
        );
        if (
          !(await withTimeout(
            queue.getJob(id),
            deadline - Date.now(),
            `Queue job ${id} cleanup verification`,
          ))
        ) {
          unresolved.delete(id);
        }
      } catch (error) {
        errors.add(
          `${id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (unresolved.size && Date.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(pollIntervalMs, deadline - Date.now())),
      );
    }
  }
  const unresolvedJobIds = [...unresolved];
  const errorsList = [...errors];
  return {
    status:
      unresolvedJobIds.length === 0 && errorsList.length === 0
        ? "PASS"
        : "FAIL",
    removedJobIds: ids.filter((id) => !unresolved.has(id)),
    unresolvedJobIds,
    activeJobIds: [...active],
    errors: errorsList,
    teardownRequired: unresolvedJobIds.length > 0,
  };
}

export async function drainOwnedQueueJobs({
  queue,
  jobIds,
  timeoutMs = 60_000,
  pollIntervalMs = 250,
}) {
  const ids = [...new Set(jobIds ?? [])];
  if (
    !queue ||
    typeof queue.getJob !== "function" ||
    ids.some((id) => typeof id !== "string" || !id) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(pollIntervalMs) ||
    pollIntervalMs <= 0
  ) {
    throw new Error("Invalid owned queue drain input");
  }
  const deadline = Date.now() + timeoutMs;
  let rows = [];
  let counts = {};
  let timedOut = false;
  while (true) {
    rows = await Promise.all(
      ids.map(async (id) => {
        try {
          const lookupTimeoutMs = deadline - Date.now();
          if (lookupTimeoutMs <= 0) {
            return { state: "active", wait: null, service: null };
          }
          const job = await withTimeout(
            queue.getJob(id),
            lookupTimeoutMs,
            `Queue job ${id} lookup`,
          );
          if (!job) return { state: "missing", wait: null, service: null };
          const stateTimeoutMs = deadline - Date.now();
          if (stateTimeoutMs <= 0) {
            return { state: "active", wait: null, service: null };
          }
          const state = await withTimeout(
            job.getState(),
            stateTimeoutMs,
            `Queue job ${id} state`,
          );
          return {
            state,
            wait:
              job.processedOn === undefined
                ? null
                : job.processedOn - job.timestamp,
            service:
              job.processedOn === undefined || job.finishedOn === undefined
                ? null
                : job.finishedOn - job.processedOn,
          };
        } catch (error) {
          if (
            Date.now() >= deadline ||
            (error instanceof Error && / exceeded \d+ms$/.test(error.message))
          ) {
            return { state: "active", wait: null, service: null };
          }
          throw error;
        }
      }),
    );
    counts = {};
    for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
    const terminal =
      (counts.completed ?? 0) + (counts.failed ?? 0) + (counts.missing ?? 0) ===
      ids.length;
    if (terminal) break;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      timedOut = true;
      break;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollIntervalMs, remainingMs)),
    );
  }
  return { rows, counts, timedOut };
}

export function validateLoopbackUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Invalid loopback URL");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(
      `Unsupported protocol for readiness benchmark: ${url.protocol}`,
    );
  }
  if (!DEFAULT_LOCALHOST_HOSTS.has(url.hostname)) {
    throw new Error(
      `Refusing non-loopback benchmark target (literal loopback required): ${url.hostname}`,
    );
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error(
      "Benchmark origin must not contain a path, query, or fragment",
    );
  }
  if (url.username || url.password) {
    throw new Error("Benchmark URL must not embed credentials");
  }
  const effectivePort = url.port || (url.protocol === "https:" ? "443" : "80");
  if (effectivePort === "5433") {
    throw new Error(
      "Refusing reserved database port 5433 for benchmark origins",
    );
  }
  return url;
}

export function validateDisposableDatabaseUrl(dbUrl, options = {}) {
  let url;
  try {
    url = new URL(dbUrl);
  } catch {
    throw new Error("Invalid DATABASE_URL");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error(`Unsupported DATABASE_URL protocol: ${url.protocol}`);
  }
  if (!DEFAULT_LOCALHOST_HOSTS.has(url.hostname)) {
    throw new Error(`Refusing non-loopback DATABASE_URL host: ${url.hostname}`);
  }
  if (url.search || url.hash) {
    throw new Error(
      "DATABASE_URL must not contain query parameters or fragments",
    );
  }
  if (/prod/i.test(url.pathname)) {
    throw new Error(`Refusing production-named database: ${url.pathname}`);
  }
  validatePerfFixtureIdentity({
    fixtureId: options.fixtureId,
    composeProject: `vibress-perf-${options.fixtureId ?? ""}`,
  });
  if (url.pathname !== `/vibress_perf_${options.fixtureId}`) {
    throw new Error(
      "Refusing DATABASE_URL outside the disposable fixture database",
    );
  }
  const port = url.port || "5432";
  if (
    !url.port ||
    (options.expectedPort !== undefined &&
      port !== String(options.expectedPort))
  ) {
    throw new Error(
      "DATABASE_URL port must match the verified disposable PostgreSQL port",
    );
  }
  if (port === "5433") {
    throw new Error(
      "Refusing reserved database port 5433 for performance fixtures",
    );
  }
  return url;
}

export function validateDisposableRedisUrl(redisUrl, options = {}) {
  let url;
  try {
    url = new URL(redisUrl);
  } catch {
    throw new Error("Invalid REDIS_URL");
  }
  if (url.protocol !== "redis:") {
    throw new Error(`Unsupported REDIS_URL protocol: ${url.protocol}`);
  }
  if (!DEFAULT_LOCALHOST_HOSTS.has(url.hostname)) {
    throw new Error(`Refusing non-loopback REDIS_URL host: ${url.hostname}`);
  }
  if (!url.password) {
    throw new Error("Disposable REDIS_URL must use the fixture password");
  }
  if (url.pathname !== "" && url.pathname !== "/" && url.pathname !== "/0") {
    throw new Error("Disposable REDIS_URL must select Redis database 0");
  }
  if (url.search || url.hash) {
    throw new Error(
      "Disposable REDIS_URL must not contain query parameters or fragments",
    );
  }
  const port = url.port || "6379";
  if (
    !url.port ||
    (options.expectedPort !== undefined &&
      port !== String(options.expectedPort))
  ) {
    throw new Error(
      "REDIS_URL port must match the verified disposable Redis port",
    );
  }
  if (port === "6380") {
    throw new Error(
      "Refusing reserved Redis port 6380 for performance fixtures",
    );
  }
  return url;
}

export function validateReadinessPort(rawPort, name = "readiness port") {
  const port = Number(rawPort);
  if (
    typeof rawPort !== "string" ||
    !/^\d{4,5}$/.test(rawPort) ||
    !Number.isSafeInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    [5432, 5433, 6379, 6380].includes(port)
  ) {
    throw new Error(
      `${name} must be a non-default TCP port from 1024 to 65535`,
    );
  }
  return String(port);
}

export function validatePerfFixtureIdentity({ fixtureId, composeProject }) {
  if (typeof fixtureId !== "string" || !/^[a-f0-9]{12}$/.test(fixtureId)) {
    throw new Error(
      "READINESS_PERF_FIXTURE_ID must be 12 lowercase hexadecimal characters",
    );
  }
  if (composeProject !== `vibress-perf-${fixtureId}`) {
    throw new Error(
      `READINESS_COMPOSE_PROJECT must be vibress-perf-${fixtureId}`,
    );
  }
  return { fixtureId, composeProject };
}

export function buildExpectedPerfComposeTopology({
  fixtureId,
  composeProject,
  tlsPort,
  postgresPort,
  redisPort,
  readinessDir,
}) {
  const { composeProject: ownedProject } = validatePerfFixtureIdentity({
    fixtureId,
    composeProject,
  });
  const ports = {
    tls: validateReadinessPort(tlsPort, "READINESS_TLS_PORT"),
    postgres: validateReadinessPort(postgresPort, "READINESS_PG_PORT"),
    redis: validateReadinessPort(redisPort, "READINESS_REDIS_PORT"),
  };
  if (new Set(Object.values(ports)).size !== 3) {
    throw new Error(
      "Readiness TLS, PostgreSQL, and Redis ports must be unique",
    );
  }
  if (
    typeof readinessDir !== "string" ||
    !path.isAbsolute(readinessDir) ||
    readinessDir.includes("\0")
  ) {
    throw new Error("READINESS_DIR must be an absolute path");
  }
  const readinessRoot = path.resolve(readinessDir);
  const frontend = `${ownedProject}_frontend`;
  const backend = `${ownedProject}_backend`;
  const readinessIngress = `${ownedProject}_readiness_ingress`;
  const volume = (name, destination) => ({
    type: "volume",
    name: `${ownedProject}_${name}`,
    destination,
    readOnly: false,
  });
  const publishedPort = (containerPort, hostPort) => ({
    containerPort,
    hostIp: "127.0.0.1",
    hostPort,
  });
  const contentMounts = [
    volume("vibress_content", "/repo/content"),
    volume("vibress_content", "/repo/apps/api/content"),
  ];
  return [
    {
      service: "api",
      replicas: 2,
      networks: [frontend, backend],
      mounts: contentMounts,
      publishedPorts: [],
    },
    {
      service: "worker",
      replicas: 2,
      networks: [frontend, backend],
      mounts: contentMounts,
      publishedPorts: [],
    },
    {
      service: "web",
      replicas: 1,
      networks: [frontend],
      mounts: contentMounts,
      publishedPorts: [],
    },
    {
      service: "admin",
      replicas: 1,
      networks: [frontend],
      mounts: [],
      publishedPorts: [],
    },
    {
      service: "portal",
      replicas: 1,
      networks: [frontend],
      mounts: [],
      publishedPorts: [],
    },
    {
      service: "gateway",
      replicas: 1,
      networks: [frontend, readinessIngress],
      mounts: [
        {
          type: "bind",
          source: path.join(READINESS_DIR, "gateway.conf.template"),
          destination: "/etc/nginx/templates/default.conf.template",
          readOnly: true,
        },
        {
          type: "bind",
          source: path.join(readinessRoot, "tls"),
          destination: "/etc/nginx/readiness-tls",
          readOnly: true,
        },
      ],
      publishedPorts: [publishedPort("8443/tcp", ports.tls)],
    },
    {
      service: "postgres",
      replicas: 1,
      networks: [backend],
      mounts: [
        volume("postgres_data", "/var/lib/postgresql/data"),
        volume("postgres_wal", "/var/lib/postgresql/wal_archive"),
      ],
      publishedPorts: [publishedPort("5432/tcp", ports.postgres)],
    },
    {
      service: "redis",
      replicas: 1,
      networks: [backend],
      mounts: [volume("redis_data", "/data")],
      publishedPorts: [publishedPort("6379/tcp", ports.redis)],
    },
    {
      service: "s3",
      replicas: 1,
      networks: [backend],
      mounts: [volume("s3_data", "/data")],
      publishedPorts: [],
    },
    {
      service: "mailpit",
      replicas: 1,
      networks: [backend],
      mounts: [],
      publishedPorts: [],
    },
    {
      service: "crm",
      replicas: 1,
      networks: [frontend, backend],
      mounts: [],
      publishedPorts: [],
    },
  ];
}

export function validateRenderedPerfComposeConfig({
  config,
  fixtureId,
  composeProject,
  tlsPort,
  postgresPort,
  redisPort,
  readinessDir,
}) {
  const invalid = () =>
    new Error("Refusing unverified rendered performance Compose configuration");
  if (
    !config ||
    typeof config !== "object" ||
    Array.isArray(config) ||
    config.name !== composeProject ||
    !config.services ||
    typeof config.services !== "object" ||
    Array.isArray(config.services) ||
    !config.networks ||
    typeof config.networks !== "object" ||
    Array.isArray(config.networks) ||
    !config.volumes ||
    typeof config.volumes !== "object" ||
    Array.isArray(config.volumes)
  ) {
    throw invalid();
  }

  const expectedTopology = buildExpectedPerfComposeTopology({
    fixtureId,
    composeProject,
    tlsPort,
    postgresPort,
    redisPort,
    readinessDir,
  });
  const sameSet = (actual, expected) =>
    actual.length === expected.length &&
    expected.every((value) => actual.includes(value));
  const expectedServiceNames = [
    ...expectedTopology.map(({ service }) => service),
    "migrate",
    "crm-setup",
  ];
  const expectedNetworkNames = ["frontend", "backend", "readiness_ingress"];
  const expectedVolumeNames = [
    "postgres_data",
    "postgres_wal",
    "redis_data",
    "vibress_content",
    "s3_data",
  ];
  if (
    !sameSet(Object.keys(config.services), expectedServiceNames) ||
    !sameSet(Object.keys(config.networks), expectedNetworkNames) ||
    !sameSet(Object.keys(config.volumes), expectedVolumeNames)
  ) {
    throw invalid();
  }

  for (const name of expectedNetworkNames) {
    const network = config.networks[name];
    if (
      !network ||
      typeof network !== "object" ||
      Array.isArray(network) ||
      network.internal !== true ||
      network.external === true ||
      network.name !== `${composeProject}_${name}` ||
      (network.driver !== undefined && network.driver !== "bridge") ||
      (network.driver_opts !== undefined &&
        Object.keys(network.driver_opts ?? {}).length > 0)
    ) {
      throw invalid();
    }
  }
  for (const name of expectedVolumeNames) {
    const volume = config.volumes[name];
    if (
      !volume ||
      typeof volume !== "object" ||
      Array.isArray(volume) ||
      volume.external === true ||
      volume.name !== `${composeProject}_${name}` ||
      (volume.driver !== undefined && volume.driver !== "local") ||
      (volume.driver_opts !== undefined &&
        Object.keys(volume.driver_opts ?? {}).length > 0)
    ) {
      throw invalid();
    }
  }

  const expectedByService = new Map([
    ...expectedTopology.map((service) => [service.service, service]),
    [
      "migrate",
      {
        networks: [`${composeProject}_backend`],
        mounts: [],
        publishedPorts: [],
      },
    ],
    [
      "crm-setup",
      {
        networks: [`${composeProject}_backend`],
        mounts: [],
        publishedPorts: [],
      },
    ],
  ]);
  for (const [serviceName, expected] of expectedByService) {
    const service = config.services[serviceName];
    if (
      !service ||
      typeof service !== "object" ||
      Array.isArray(service) ||
      service.network_mode !== undefined
    ) {
      throw invalid();
    }

    const actualNetworks = Array.isArray(service.networks)
      ? service.networks
      : service.networks && typeof service.networks === "object"
        ? Object.keys(service.networks)
        : [];
    const expectedNetworks = expected.networks.map((name) =>
      name.slice(`${composeProject}_`.length),
    );
    if (
      actualNetworks.some((name) => typeof name !== "string") ||
      !sameSet(actualNetworks, expectedNetworks)
    ) {
      throw invalid();
    }

    const actualMounts = service.volumes ?? [];
    if (
      !Array.isArray(actualMounts) ||
      actualMounts.length !== expected.mounts.length
    ) {
      throw invalid();
    }
    const mountKeys = actualMounts.map((mount) => {
      if (
        !mount ||
        typeof mount !== "object" ||
        Array.isArray(mount) ||
        typeof mount.type !== "string" ||
        typeof mount.source !== "string" ||
        typeof mount.target !== "string"
      ) {
        throw invalid();
      }
      const expectedName =
        mount.type === "volume"
          ? `${composeProject}_${mount.source}`
          : mount.source;
      return JSON.stringify({
        type: mount.type,
        name: expectedName,
        destination: mount.target,
        readOnly: mount.read_only === true,
      });
    });
    const expectedMountKeys = expected.mounts.map((mount) =>
      JSON.stringify({
        type: mount.type,
        name: mount.type === "volume" ? mount.name : mount.source,
        destination: mount.destination,
        readOnly: mount.readOnly,
      }),
    );
    if (!sameSet(mountKeys, expectedMountKeys)) throw invalid();

    const actualPorts = service.ports ?? [];
    if (!Array.isArray(actualPorts)) throw invalid();
    const actualPortKeys = actualPorts.map((port) => {
      if (
        !port ||
        typeof port !== "object" ||
        Array.isArray(port) ||
        !Number.isSafeInteger(Number(port.target)) ||
        typeof port.published !== "string" ||
        typeof port.host_ip !== "string" ||
        (port.protocol !== undefined && port.protocol !== "tcp") ||
        (port.mode !== undefined && port.mode !== "host")
      ) {
        throw invalid();
      }
      return JSON.stringify({
        containerPort: `${Number(port.target)}/tcp`,
        hostIp: port.host_ip,
        hostPort: port.published,
      });
    });
    const expectedPortKeys = expected.publishedPorts.map((port) =>
      JSON.stringify(port),
    );
    if (!sameSet(actualPortKeys, expectedPortKeys)) throw invalid();
  }
  return true;
}

export function validateOwnedPerfResourceInventory({
  fixtureId,
  composeProject,
  containers,
  allContainers = containers,
  networks,
  volumes,
  readinessDir,
  tlsPort,
  postgresPort,
  redisPort,
  allowPartial = false,
}) {
  validatePerfFixtureIdentity({ fixtureId, composeProject });
  if (
    !Array.isArray(containers) ||
    !Array.isArray(allContainers) ||
    !Array.isArray(networks) ||
    !Array.isArray(volumes) ||
    typeof allowPartial !== "boolean"
  ) {
    throw new Error("Invalid disposable resource inventory");
  }
  const expectedServices = [
    ...buildExpectedPerfComposeTopology({
      fixtureId,
      composeProject,
      tlsPort,
      postgresPort,
      redisPort,
      readinessDir,
    }),
    {
      service: "migrate",
      replicas: 1,
      networks: [`${composeProject}_backend`],
      mounts: [],
      publishedPorts: [],
    },
    {
      service: "crm-setup",
      replicas: 1,
      networks: [`${composeProject}_backend`],
      mounts: [],
      publishedPorts: [],
    },
  ];

  const expectedNetworks = new Map(
    ["frontend", "backend", "readiness_ingress"].map((name) => [
      `${composeProject}_${name}`,
      name,
    ]),
  );
  const expectedVolumes = new Map(
    [
      "postgres_data",
      "postgres_wal",
      "redis_data",
      "vibress_content",
      "s3_data",
    ].map((name) => [`${composeProject}_${name}`, name]),
  );
  const expectedReplicas = new Map([
    ["api", 2],
    ["worker", 2],
    ["web", 1],
    ["admin", 1],
    ["portal", 1],
    ["gateway", 1],
    ["postgres", 1],
    ["redis", 1],
    ["s3", 1],
    ["mailpit", 1],
    ["crm", 1],
    ["migrate", 1],
    ["crm-setup", 1],
  ]);
  const expectedMountsByService = new Map(
    [...expectedReplicas.keys()].map((service) => [service, []]),
  );
  const expectedVolumeMount = (name, destination) =>
    JSON.stringify({
      type: "volume",
      name: `${composeProject}_${name}`,
      source: null,
      destination,
      readOnly: false,
    });
  const contentMounts = [
    expectedVolumeMount("vibress_content", "/repo/content"),
    expectedVolumeMount("vibress_content", "/repo/apps/api/content"),
  ];
  for (const service of ["api", "worker", "web"]) {
    expectedMountsByService.set(service, contentMounts);
  }
  expectedMountsByService.set("postgres", [
    expectedVolumeMount("postgres_data", "/var/lib/postgresql/data"),
    expectedVolumeMount("postgres_wal", "/var/lib/postgresql/wal_archive"),
  ]);
  expectedMountsByService.set("redis", [
    expectedVolumeMount("redis_data", "/data"),
  ]);
  expectedMountsByService.set("s3", [expectedVolumeMount("s3_data", "/data")]);
  if (expectedMountsByService.has("gateway")) {
    if (
      typeof readinessDir !== "string" ||
      !path.isAbsolute(readinessDir) ||
      readinessDir.includes("\0")
    ) {
      if (
        containers.some(
          (container) =>
            container?.Config?.Labels?.["com.docker.compose.service"] ===
            "gateway",
        )
      ) {
        throw new Error("READINESS_DIR is required for gateway mount identity");
      }
    } else {
      expectedMountsByService.set("gateway", [
        JSON.stringify({
          type: "bind",
          name: null,
          source: path.join(READINESS_DIR, "gateway.conf.template"),
          destination: "/etc/nginx/templates/default.conf.template",
          readOnly: true,
        }),
        JSON.stringify({
          type: "bind",
          name: null,
          source: path.join(path.resolve(readinessDir), "tls"),
          destination: "/etc/nginx/readiness-tls",
          readOnly: true,
        }),
      ]);
    }
  }
  const emptyOptions = (options) =>
    options === null ||
    (options !== undefined &&
      typeof options === "object" &&
      !Array.isArray(options) &&
      Object.keys(options).length === 0);
  const seenContainerIds = new Set();
  const seenContainerNames = new Set();
  const ownedContainers = [];

  for (const container of containers) {
    const labels = container?.Config?.Labels;
    const service = labels?.["com.docker.compose.service"];
    const replica = Number(labels?.["com.docker.compose.container-number"]);
    const maximumReplicas = expectedReplicas.get(service);
    const expectedMounts = expectedMountsByService.get(service);
    if (
      labels?.["com.docker.compose.project"] !== composeProject ||
      !maximumReplicas ||
      typeof container.Id !== "string" ||
      !container.Id.trim() ||
      !Number.isSafeInteger(replica) ||
      replica < 1 ||
      replica > maximumReplicas ||
      container.Name !== `/${composeProject}-${service}-${replica}` ||
      seenContainerIds.has(container.Id) ||
      seenContainerNames.has(container.Name)
    ) {
      throw new Error("Refusing unexpected or foreign Compose container");
    }
    seenContainerIds.add(container.Id);
    seenContainerNames.add(container.Name);
    if (!Array.isArray(container.Mounts)) {
      throw new Error("Refusing missing Compose container mount metadata");
    }
    const sortedExpectedMounts = [...expectedMounts].sort();
    const actualMounts = container.Mounts.map((mount) => {
      if (
        !mount ||
        !["volume", "bind"].includes(mount.Type) ||
        typeof mount.Destination !== "string" ||
        !mount.Destination.startsWith("/") ||
        typeof mount.RW !== "boolean" ||
        (mount.Type === "volume" && typeof mount.Name !== "string") ||
        (mount.Type === "bind" && typeof mount.Source !== "string")
      ) {
        throw new Error("Refusing invalid Compose container mount metadata");
      }
      return JSON.stringify({
        type: mount.Type,
        name: mount.Type === "volume" ? mount.Name : null,
        source: mount.Type === "bind" ? mount.Source : null,
        destination: mount.Destination,
        readOnly: !mount.RW,
      });
    });
    const sortedActualMounts = actualMounts.sort();
    if (
      sortedActualMounts.length !== sortedExpectedMounts.length ||
      sortedActualMounts.some(
        (mount, index) => mount !== sortedExpectedMounts[index],
      )
    ) {
      throw new Error("Refusing unexpected or foreign Compose container mount");
    }
    ownedContainers.push(container);
  }

  const seenNetworkIds = new Set();
  const seenNetworkNames = new Set();
  const networkIdsByName = new Map();
  const networkMembersByName = new Map();
  const containersById = new Map(
    ownedContainers.map((container) => [container.Id, container]),
  );
  for (const network of networks) {
    const name = expectedNetworks.get(network?.Name);
    const labels = network?.Labels;
    const members = network?.Containers;
    if (
      !name ||
      typeof network.Id !== "string" ||
      !network.Id.trim() ||
      seenNetworkIds.has(network.Id) ||
      seenNetworkNames.has(network.Name) ||
      network.Driver !== "bridge" ||
      network.Scope !== "local" ||
      network.Internal !== true ||
      !Object.hasOwn(network, "Options") ||
      !emptyOptions(network.Options) ||
      !Object.hasOwn(network, "Containers") ||
      (members !== null &&
        (typeof members !== "object" || Array.isArray(members))) ||
      labels?.["com.docker.compose.project"] !== composeProject ||
      labels?.["com.docker.compose.network"] !== name
    ) {
      throw new Error(
        "Refusing unexpected, foreign, or unsafe Compose network",
      );
    }
    seenNetworkIds.add(network.Id);
    seenNetworkNames.add(network.Name);
    networkIdsByName.set(network.Name, network.Id);
    const memberIds = new Set();
    for (const [containerId, member] of Object.entries(members ?? {})) {
      const container = containersById.get(containerId);
      if (
        !container ||
        !member ||
        typeof member !== "object" ||
        container.NetworkSettings?.Networks?.[network.Name]?.NetworkID !==
          network.Id
      ) {
        throw new Error(
          "Refusing foreign or unverifiable Compose network attachment",
        );
      }
      memberIds.add(containerId);
    }
    networkMembersByName.set(network.Name, memberIds);
  }

  for (const container of ownedContainers) {
    const attachedNetworks = container.NetworkSettings?.Networks;
    if (
      !attachedNetworks ||
      typeof attachedNetworks !== "object" ||
      Array.isArray(attachedNetworks) ||
      typeof container.State?.Running !== "boolean" ||
      (container.State.Running && Object.keys(attachedNetworks).length === 0)
    ) {
      throw new Error("Refusing missing Compose container network metadata");
    }
    for (const [networkName, endpoint] of Object.entries(attachedNetworks)) {
      if (
        typeof endpoint?.NetworkID !== "string" ||
        !endpoint.NetworkID.trim() ||
        networkIdsByName.get(networkName) !== endpoint.NetworkID
      ) {
        throw new Error(
          "Refusing Compose container network backing ID mismatch",
        );
      }
      if (
        container.State.Running &&
        !networkMembersByName.get(networkName)?.has(container.Id)
      ) {
        throw new Error("Refusing missing Compose network membership metadata");
      }
    }
  }

  const seenVolumeNames = new Set();
  const seenVolumeMountpoints = new Set();
  for (const volume of volumes) {
    const name = expectedVolumes.get(volume?.Name);
    const labels = volume?.Labels;
    const mountpoint = volume?.Mountpoint;
    if (
      !name ||
      seenVolumeNames.has(volume.Name) ||
      typeof mountpoint !== "string" ||
      !path.isAbsolute(mountpoint) ||
      mountpoint.includes("\0") ||
      seenVolumeMountpoints.has(path.resolve(mountpoint)) ||
      volume.Driver !== "local" ||
      !Object.hasOwn(volume, "Options") ||
      !emptyOptions(volume.Options) ||
      labels?.["com.docker.compose.project"] !== composeProject ||
      labels?.["com.docker.compose.volume"] !== name
    ) {
      throw new Error("Refusing unexpected, foreign, or unsafe Compose volume");
    }
    seenVolumeNames.add(volume.Name);
    seenVolumeMountpoints.add(path.resolve(mountpoint));
  }
  const allContainerIds = new Set();
  for (const container of allContainers) {
    if (
      typeof container?.Id !== "string" ||
      !container.Id.trim() ||
      allContainerIds.has(container.Id) ||
      !Array.isArray(container.Mounts)
    ) {
      throw new Error(
        "Refusing incomplete Engine-wide container mount inventory",
      );
    }
    allContainerIds.add(container.Id);
    for (const mount of container.Mounts) {
      if (!mount || typeof mount.Type !== "string") {
        throw new Error(
          "Refusing invalid Engine-wide container mount metadata",
        );
      }
      if (mount.Type !== "bind") continue;
      if (
        typeof mount.Source !== "string" ||
        !path.isAbsolute(mount.Source) ||
        mount.Source.includes("\0")
      ) {
        throw new Error("Refusing unverifiable Engine-wide bind mount source");
      }
      const source = path.resolve(mount.Source);
      for (const mountpoint of seenVolumeMountpoints) {
        const relative = path.relative(mountpoint, source);
        if (
          relative === "" ||
          (relative !== ".." &&
            !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative))
        ) {
          throw new Error(
            "Refusing foreign bind-mount consumer of a disposable fixture volume",
          );
        }
      }
    }
  }
  if (ownedContainers.some(({ Id }) => !allContainerIds.has(Id))) {
    throw new Error(
      "Refusing project containers missing from Engine-wide inspection",
    );
  }
  if (
    ownedContainers.some((container) =>
      container.Mounts.some(
        (mount) => mount.Type === "volume" && !seenVolumeNames.has(mount.Name),
      ),
    )
  ) {
    throw new Error(
      "Refusing container mount to an uninspected Compose volume",
    );
  }

  if (
    !allowPartial &&
    (seenNetworkNames.size !== expectedNetworks.size ||
      seenVolumeNames.size !== expectedVolumes.size)
  ) {
    throw new Error("Missing expected disposable Compose network or volume");
  }
  validateOwnedComposeTargets({
    fixtureId,
    composeProject,
    containers,
    targets: [],
    expectedServices,
    allowPartial: true,
  });
  return true;
}

export function validateOwnedComposeTargets({
  fixtureId,
  composeProject,
  containers,
  targets,
  expectedServices,
  requiredServices = [],
  allowPartial = false,
}) {
  validatePerfFixtureIdentity({ fixtureId, composeProject });
  if (
    !Array.isArray(containers) ||
    (!allowPartial && containers.length === 0) ||
    typeof allowPartial !== "boolean"
  ) {
    throw new Error(
      "No running containers found for the disposable Compose project",
    );
  }
  if (!Array.isArray(requiredServices)) {
    throw new Error("Required Compose services must be an array");
  }
  if (!Array.isArray(expectedServices) || expectedServices.length === 0) {
    throw new Error("Complete expected Compose service topology is required");
  }
  const sameSet = (actual, expected) => {
    if (actual.length !== expected.length) return false;
    const sortedExpected = [...expected].sort();
    return [...actual]
      .sort()
      .every((value, index) => value === sortedExpected[index]);
  };
  const normalizeHost = (host) => (host === "[::1]" ? "::1" : host);
  const expectedByService = new Map();
  const expectedNetworkSet = new Set();
  const normalizeExpectedMount = (mount) => {
    if (
      !mount ||
      !["volume", "bind"].includes(mount.type) ||
      typeof mount.destination !== "string" ||
      !mount.destination.startsWith("/") ||
      typeof mount.readOnly !== "boolean" ||
      (mount.type === "volume" &&
        (typeof mount.name !== "string" ||
          !mount.name.startsWith(`${composeProject}_`) ||
          mount.source !== undefined)) ||
      (mount.type === "bind" &&
        (mount.name !== undefined ||
          typeof mount.source !== "string" ||
          !mount.source.startsWith("/")))
    ) {
      throw new Error("Invalid expected Compose mount identity");
    }
    return JSON.stringify({
      type: mount.type,
      name: mount.type === "volume" ? mount.name : null,
      source: mount.type === "bind" ? mount.source : null,
      destination: mount.destination,
      readOnly: mount.readOnly,
    });
  };
  const normalizeInspectedMount = (mount) => {
    if (
      !mount ||
      !["volume", "bind"].includes(mount.Type) ||
      typeof mount.Destination !== "string" ||
      typeof mount.RW !== "boolean" ||
      (mount.Type === "volume" && typeof mount.Name !== "string") ||
      (mount.Type === "bind" && typeof mount.Source !== "string")
    ) {
      throw new Error("Invalid inspected Compose mount identity");
    }
    return JSON.stringify({
      type: mount.Type,
      name: mount.Type === "volume" ? mount.Name : null,
      source: mount.Type === "bind" ? mount.Source : null,
      destination: mount.Destination,
      readOnly: !mount.RW,
    });
  };
  for (const expected of expectedServices) {
    if (
      !expected ||
      typeof expected.service !== "string" ||
      !/^[A-Za-z0-9_.-]+$/.test(expected.service) ||
      expectedByService.has(expected.service) ||
      !Number.isSafeInteger(expected.replicas) ||
      expected.replicas < 1 ||
      !Array.isArray(expected.networks) ||
      expected.networks.length === 0 ||
      new Set(expected.networks).size !== expected.networks.length ||
      expected.networks.some(
        (network) =>
          typeof network !== "string" ||
          !network.startsWith(`${composeProject}_`),
      ) ||
      !Array.isArray(expected.mounts) ||
      !Array.isArray(expected.publishedPorts)
    ) {
      throw new Error("Invalid expected Compose service topology");
    }
    expected.networks.forEach((network) => expectedNetworkSet.add(network));
    const mounts = expected.mounts.map(normalizeExpectedMount).sort();
    const publishedPorts = expected.publishedPorts.map((port) => {
      const containerPortNumber = Number(port?.containerPort?.split("/")[0]);
      if (
        !port ||
        typeof port.containerPort !== "string" ||
        !/^\d{1,5}\/(tcp|udp|sctp)$/.test(port.containerPort) ||
        !Number.isSafeInteger(containerPortNumber) ||
        containerPortNumber < 1 ||
        containerPortNumber > 65535 ||
        !DEFAULT_LOCALHOST_HOSTS.has(
          port.hostIp === "::1" ? "[::1]" : port.hostIp,
        ) ||
        !/^\d{1,5}$/.test(String(port.hostPort)) ||
        Number(port.hostPort) < 1 ||
        Number(port.hostPort) > 65535
      ) {
        throw new Error("Invalid expected Compose published port");
      }
      return JSON.stringify({
        containerPort: port.containerPort,
        hostIp: normalizeHost(port.hostIp),
        hostPort: String(port.hostPort),
      });
    });
    if (new Set(publishedPorts).size !== publishedPorts.length) {
      throw new Error("Duplicate expected Compose published port");
    }
    expectedByService.set(expected.service, {
      ...expected,
      mounts,
      publishedPorts,
    });
  }
  const requiredServiceSet = new Set();
  for (const service of requiredServices) {
    if (
      typeof service !== "string" ||
      !service ||
      requiredServiceSet.has(service)
    ) {
      throw new Error("Invalid or duplicate required Compose service");
    }
    requiredServiceSet.add(service);
    if (!expectedByService.has(service)) {
      throw new Error(
        `Complete expected service topology is missing required service ${service}`,
      );
    }
  }
  if (!Array.isArray(targets) || (!allowPartial && targets.length === 0)) {
    throw new Error("At least one owned Compose service target is required");
  }
  const targetKeys = new Set();
  for (const target of targets) {
    if (
      !target ||
      !DEFAULT_LOCALHOST_HOSTS.has(target.host) ||
      !Number.isSafeInteger(Number(target.port)) ||
      Number(target.port) < 1 ||
      Number(target.port) > 65535 ||
      !Number.isSafeInteger(Number(target.containerPort)) ||
      Number(target.containerPort) < 1 ||
      Number(target.containerPort) > 65535 ||
      typeof target.service !== "string" ||
      target.service.length === 0
    ) {
      throw new Error("Invalid loopback Compose target");
    }
    const targetKey = `${target.service}:${target.containerPort}`;
    if (targetKeys.has(targetKey)) {
      throw new Error("Duplicate owned Compose service target");
    }
    targetKeys.add(targetKey);
    const expected = expectedByService.get(target.service);
    if (!expected) {
      throw new Error(
        `Complete expected service topology is missing target service ${target.service}`,
      );
    }
    const targetContainerPort = `${target.containerPort}/tcp`;
    const targetHost = normalizeHost(target.host);
    if (
      !expected.publishedPorts.includes(
        JSON.stringify({
          containerPort: targetContainerPort,
          hostIp: targetHost,
          hostPort: String(target.port),
        }),
      )
    ) {
      throw new Error(
        `Target ${target.service}:${target.port} is not bound to container port ${targetContainerPort} in the exact published port set`,
      );
    }
  }

  const containerIds = new Set();
  const containerNames = new Set();
  const serviceReplicas = new Map();
  const actualNetworkSet = new Set();
  const actualPortsByService = new Map();
  for (const container of containers) {
    const labels = container?.Config?.Labels;
    const service = labels?.["com.docker.compose.service"];
    const expected = expectedByService.get(service);
    const replica = Number(labels?.["com.docker.compose.container-number"]);
    if (labels?.["com.docker.compose.project"] !== composeProject) {
      throw new Error("Refusing containers outside the owned project");
    }
    if (!expected) {
      throw new Error(
        `Refusing unexpected service ${String(service)} in owned project`,
      );
    }
    if (
      typeof container.Id !== "string" ||
      !container.Id ||
      typeof container.Name !== "string" ||
      !Number.isSafeInteger(replica) ||
      replica < 1 ||
      replica > expected.replicas ||
      container.Name !== `/${composeProject}-${service}-${replica}` ||
      containerIds.has(container.Id) ||
      containerNames.has(container.Name)
    ) {
      throw new Error("Invalid owned Compose container identity");
    }
    containerIds.add(container.Id);
    containerNames.add(container.Name);
    if (
      typeof container?.State?.Running !== "boolean" ||
      (!allowPartial && container.State.Running !== true)
    ) {
      throw new Error("Refusing non-running disposable project containers");
    }
    const replicas = serviceReplicas.get(service) ?? new Set();
    if (replicas.has(replica)) {
      throw new Error(`Duplicate Compose replica ${service}-${replica}`);
    }
    replicas.add(replica);
    serviceReplicas.set(service, replicas);

    const networks = Object.keys(container.NetworkSettings?.Networks ?? {});
    if (
      (container.State.Running || !allowPartial
        ? !sameSet(networks, expected.networks)
        : networks.some((network) => !expected.networks.includes(network))) ||
      networks.some((network) => !expectedNetworkSet.has(network))
    ) {
      throw new Error(
        `Refusing network identity mismatch for owned service ${service}`,
      );
    }
    networks.forEach((network) => actualNetworkSet.add(network));

    if (!Array.isArray(container.Mounts)) {
      throw new Error(`Invalid mount identity for owned service ${service}`);
    }
    const actualMounts = container.Mounts.map(normalizeInspectedMount).sort();
    if (!sameSet(actualMounts, expected.mounts)) {
      throw new Error(
        `Refusing mount identity mismatch for owned service ${service}`,
      );
    }

    const portMap = container.NetworkSettings?.Ports;
    if (!portMap || typeof portMap !== "object" || Array.isArray(portMap)) {
      throw new Error(
        `Invalid published port set for owned service ${service}`,
      );
    }
    const servicePorts = actualPortsByService.get(service) ?? [];
    for (const [containerPort, bindings] of Object.entries(portMap)) {
      if (bindings === null) continue;
      if (!Array.isArray(bindings)) {
        throw new Error(
          `Invalid published port set for owned service ${service}`,
        );
      }
      for (const binding of bindings) {
        const containerPortNumber = Number(containerPort.split("/")[0]);
        if (
          !/^\d{1,5}\/(tcp|udp|sctp)$/.test(containerPort) ||
          !Number.isSafeInteger(containerPortNumber) ||
          containerPortNumber < 1 ||
          containerPortNumber > 65535
        ) {
          throw new Error(
            `Refusing invalid published port set for owned service ${service}`,
          );
        }
        if (
          !binding ||
          !DOCKER_LOOPBACK_HOSTS.has(binding.HostIp) ||
          !/^\d{1,5}$/.test(String(binding.HostPort)) ||
          Number(binding.HostPort) < 1 ||
          Number(binding.HostPort) > 65535
        ) {
          throw new Error(
            `Refusing non-loopback binding or invalid host port for owned service ${service}`,
          );
        }
        servicePorts.push(
          JSON.stringify({
            containerPort,
            hostIp: normalizeHost(binding.HostIp),
            hostPort: String(binding.HostPort),
          }),
        );
      }
    }
    actualPortsByService.set(service, servicePorts);
    if (
      (container.State.Running || !allowPartial || servicePorts.length > 0) &&
      !sameSet(servicePorts, expected.publishedPorts)
    ) {
      throw new Error(
        `Refusing published port set mismatch for owned service ${service}`,
      );
    }
  }

  for (const [service, expected] of expectedByService) {
    const replicas = serviceReplicas.get(service) ?? new Set();
    if (
      (!allowPartial && replicas.size !== expected.replicas) ||
      (!allowPartial &&
        Array.from({ length: expected.replicas }, (_, index) => index + 1).some(
          (replica) => !replicas.has(replica),
        ))
    ) {
      throw new Error(
        `Missing or duplicate expected Compose service replica for ${service}`,
      );
    }
    if (
      !allowPartial &&
      !sameSet(actualPortsByService.get(service) ?? [], expected.publishedPorts)
    ) {
      throw new Error(
        `Refusing published port set mismatch for owned service ${service}`,
      );
    }
  }
  if (
    (!allowPartial &&
      !sameSet([...actualNetworkSet], [...expectedNetworkSet])) ||
    (allowPartial &&
      [...actualNetworkSet].some((network) => !expectedNetworkSet.has(network)))
  ) {
    throw new Error("Refusing unexpected network in owned Compose project");
  }
  for (const target of targets) {
    const targetHost = normalizeHost(target.host);
    const boundTargets = (
      actualPortsByService.get(target.service) ?? []
    ).filter(
      (port) =>
        port ===
        JSON.stringify({
          containerPort: `${target.containerPort}/tcp`,
          hostIp: targetHost,
          hostPort: String(target.port),
        }),
    );
    if (boundTargets.length !== 1) {
      throw new Error(
        `Target ${target.service}:${target.port} is not bound to exactly one verified loopback port by the owned project`,
      );
    }
  }
  return true;
}

export function withTimeout(promise, timeoutMs, label) {
  const work = Promise.resolve(promise);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    void work.catch(() => {});
    return Promise.reject(
      new Error("Timeout must be a positive finite number"),
    );
  }
  let timer;
  return Promise.race([
    work,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} exceeded ${timeoutMs}ms`)),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export function calculatePercentile(values, p) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(
    0,
    Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(2));
}

export function collectHardwareProfile(meta = {}) {
  const cpus = os.cpus();
  return {
    capturedAtUtc: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    nodeVersion: process.version,
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCores: cpus.length,
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
    freeMemoryMb: Math.round(os.freemem() / (1024 * 1024)),
    topology: meta.topology ?? "single-host-loopback-disposable-stack",
    replicas: meta.replicas ?? {
      api: 2,
      worker: 2,
      web: 1,
      admin: 1,
      portal: 1,
      gateway: 1,
    },
    pgVersion: meta.pgVersion ?? null,
    redisVersion: meta.redisVersion ?? null,
    dataset: meta.dataset ?? null,
    scopeDisclaimer:
      "Measured on disclosed local/staging disposable hardware and seeded fixture only; never extrapolate directly to untested production hardware or multi-region capacity.",
  };
}

export function summarizeAutocannonResult({
  name,
  phase,
  connections,
  durationSeconds,
  result: inputResult,
  latenciesMs = [],
  budget,
}) {
  const failures = [];
  const result =
    inputResult &&
    typeof inputResult === "object" &&
    !Array.isArray(inputResult)
      ? inputResult
      : {};
  if (result !== inputResult)
    failures.push("invalid autocannon result telemetry");
  const count = (value, name) => {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      failures.push(`invalid ${name} telemetry`);
      return 0;
    }
    return value;
  };
  const metric = (value, name) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      failures.push(`invalid ${name} telemetry`);
      return 0;
    }
    return value;
  };
  const statusCounts = {};
  const statusBucketTotals = {
    "1xx": 0,
    "2xx": 0,
    "3xx": 0,
    "4xx": 0,
    "5xx": 0,
  };
  if (
    result.statusCodeStats &&
    typeof result.statusCodeStats === "object" &&
    !Array.isArray(result.statusCodeStats)
  ) {
    for (const [code, stat] of Object.entries(result.statusCodeStats)) {
      if (!/^[1-5]\d\d$/.test(code)) {
        failures.push(`invalid status code telemetry: ${code}`);
        continue;
      }
      const statusCount = count(stat?.count, `status ${code}`);
      statusCounts[code] = statusCount;
      const bucket = `${code[0]}xx`;
      statusBucketTotals[bucket] += statusCount;
    }
  } else {
    failures.push("invalid status-code telemetry");
  }
  const count1xx = count(result["1xx"], "1xx response count");
  const count2xx = count(result["2xx"], "2xx");
  const count3xx = count(result["3xx"], "3xx response count");
  const count429 = count(statusCounts["429"] ?? 0, "429");
  const count5xx = count(result["5xx"], "5xx");
  const count4xx = count(result["4xx"], "4xx");
  const totalRequests = count(result.requests?.total, "request count");
  const responseBuckets = {
    "1xx": count1xx,
    "2xx": count2xx,
    "3xx": count3xx,
    "4xx": count4xx,
    "5xx": count5xx,
  };
  for (const [bucket, count] of Object.entries(responseBuckets)) {
    if (statusBucketTotals[bucket] !== count) {
      failures.push(
        `${bucket} response and status-code telemetry do not match`,
      );
    }
  }
  if (
    Object.values(responseBuckets).reduce((sum, count) => sum + count, 0) !==
    totalRequests
  ) {
    failures.push(
      "response status counts do not match completed request telemetry",
    );
  }
  const other4xx = Math.max(0, count4xx - count429);
  if (count1xx > 0 || count3xx > 0) {
    failures.push("unexpected 1xx/3xx HTTP responses");
  }
  const transportErrors =
    count(result.errors, "transport error") +
    count(result.timeouts, "timeout") +
    count(result.resets, "reset");
  const sentRequests = count(result.requests?.sent, "sent request count");
  if (sentRequests < totalRequests) {
    failures.push("sent request count is below completed request count");
  }
  const denominator = Math.max(1, totalRequests + transportErrors);

  const serverErrorRate = Number((count5xx / denominator).toFixed(6));
  const transportErrorRate = Number((transportErrors / denominator).toFixed(6));
  const nonAllowed4xxRate = Number((other4xx / denominator).toFixed(6));

  const validLatencies = Array.isArray(latenciesMs)
    ? latenciesMs.filter((sample) => Number.isFinite(sample) && sample >= 0)
    : [];
  if (
    !Array.isArray(latenciesMs) ||
    validLatencies.length !== latenciesMs.length
  ) {
    failures.push("invalid latency sample telemetry");
  }
  const minLatencySamples = budget?.minLatencySamples ?? MIN_HTTP_SAMPLES;
  if (validLatencies.length < minLatencySamples) {
    failures.push(
      `latency samples ${validLatencies.length} below ${minLatencySamples}`,
    );
  }
  const p50Ms =
    validLatencies.length >= minLatencySamples
      ? calculatePercentile(validLatencies, 0.5)
      : null;
  const p95Ms =
    validLatencies.length >= minLatencySamples
      ? calculatePercentile(validLatencies, 0.95)
      : null;
  const p99Ms =
    validLatencies.length >= minLatencySamples
      ? calculatePercentile(validLatencies, 0.99)
      : null;

  if (totalRequests === 0) {
    failures.push("zero completed requests");
  }
  if (totalRequests < (budget?.minRequests ?? MIN_HTTP_SAMPLES)) {
    failures.push(
      `request samples ${totalRequests} below ${budget?.minRequests ?? MIN_HTTP_SAMPLES}`,
    );
  }
  const measuredDurationSeconds = metric(result.duration, "duration");
  if (measuredDurationSeconds < durationSeconds) {
    failures.push(
      `duration ${measuredDurationSeconds}s below ${durationSeconds}s`,
    );
  }
  const rps = metric(result.requests?.average, "request rate");
  const throughputBytesPerSec = metric(
    result.throughput?.average,
    "throughput",
  );
  const maxMs = metric(result.latency?.max, "maximum latency");
  if (validLatencies.length > 0 && maxMs < Math.max(...validLatencies)) {
    failures.push("maximum latency is below a recorded latency sample");
  }
  if (budget) {
    if (serverErrorRate > (budget.maxServerErrorRate ?? 0)) {
      failures.push(
        `5xx error rate ${serverErrorRate} exceeds ${budget.maxServerErrorRate ?? 0}`,
      );
    }
    if (transportErrorRate > (budget.maxTransportErrorRate ?? 0)) {
      failures.push(
        `transport/timeout error rate ${transportErrorRate} exceeds ${budget.maxTransportErrorRate ?? 0}`,
      );
    }
    if (other4xx > 0 && !budget.allowOther4xx) {
      failures.push(`unexpected non-429 4xx responses: ${other4xx}`);
    }
    if (count429 > 0 && !budget.allowRateLimit429) {
      failures.push(`unexpected 429 rate-limit responses: ${count429}`);
    }
    if (budget.p95Ms !== undefined && p95Ms === null) {
      failures.push("p95 unavailable because latency sample floor was not met");
    } else if (budget.p95Ms !== undefined && p95Ms > budget.p95Ms) {
      failures.push(`p95 ${p95Ms}ms exceeds ${budget.p95Ms}ms`);
    }
    if (budget.p99Ms !== undefined && p99Ms === null) {
      failures.push("p99 unavailable because latency sample floor was not met");
    } else if (budget.p99Ms !== undefined && p99Ms > budget.p99Ms) {
      failures.push(`p99 ${p99Ms}ms exceeds ${budget.p99Ms}ms`);
    }
    if (budget.minSuccess2xx !== undefined && count2xx < budget.minSuccess2xx) {
      failures.push(`2xx count ${count2xx} below ${budget.minSuccess2xx}`);
    }
  }

  return {
    name,
    phase,
    connections,
    durationSeconds: Number(measuredDurationSeconds.toFixed(2)),
    totalRequests,
    latencySampleCount: validLatencies.length,
    rps: Number(rps.toFixed(2)),
    throughputBytesPerSec: Number(throughputBytesPerSec.toFixed(2)),
    count2xx,
    count429,
    other4xx,
    count5xx,
    transportErrors,
    serverErrorRate,
    transportErrorRate,
    nonAllowed4xxRate,
    statusCounts,
    p50Ms,
    p95Ms,
    p99Ms,
    maxMs: Number(maxMs.toFixed(2)),
    status: failures.length === 0 ? "PASS" : "FAIL",
    failures,
  };
}

export function evaluateMemoryDrift(
  snapshots,
  maxGrowthMb = DEFAULT_SLO_BUDGETS.soakMemory.maxRssGrowthMb,
  expectedServices = [],
) {
  if (!Number.isFinite(maxGrowthMb) || maxGrowthMb < 0) {
    return {
      status: "FAIL",
      services: {},
      failures: ["invalid RSS growth budget"],
    };
  }
  if (!Array.isArray(expectedServices)) {
    return {
      status: "FAIL",
      services: {},
      failures: ["invalid expected RSS services"],
    };
  }
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return {
      status: "FAIL",
      services: {},
      failures: ["no RSS telemetry samples"],
    };
  }
  const byService = new Map();
  const failures = [];
  for (const sample of snapshots) {
    if (
      !sample ||
      typeof sample.service !== "string" ||
      sample.service.length === 0 ||
      !Number.isFinite(sample.rssMb) ||
      sample.rssMb <= 0 ||
      !Number.isFinite(sample.cpuPercent) ||
      sample.cpuPercent < 0 ||
      !Number.isFinite(sample.atMs) ||
      sample.atMs < 0
    ) {
      failures.push("invalid RSS telemetry sample");
      continue;
    }
    const list = byService.get(sample.service) ?? [];
    list.push({
      rssMb: sample.rssMb,
      cpuPercent: sample.cpuPercent,
      atMs: sample.atMs,
    });
    byService.set(sample.service, list);
  }
  const services = {};
  for (const service of expectedServices) {
    if (!byService.has(service))
      failures.push(`missing RSS telemetry for ${service}`);
  }
  for (const [service, values] of byService.entries()) {
    if (values.length < MIN_MEMORY_SAMPLES) {
      failures.push(
        `${service} RSS samples ${values.length} below ${MIN_MEMORY_SAMPLES}`,
      );
    }
    if (
      values.some(
        (sample, index) => index > 0 && sample.atMs <= values[index - 1].atMs,
      )
    ) {
      failures.push(`${service} RSS sample timestamps are not increasing`);
    }
    const startRssMb = Number(values[0].rssMb.toFixed(2));
    const peakRssMb = Number(
      Math.max(...values.map((sample) => sample.rssMb)).toFixed(2),
    );
    const endRssMb = Number(values[values.length - 1].rssMb.toFixed(2));
    const peakCpuPercent = Number(
      Math.max(...values.map((sample) => sample.cpuPercent)).toFixed(2),
    );
    const cpuPercentP95 = calculatePercentile(
      values.map((sample) => sample.cpuPercent),
      0.95,
    );
    const growthMb = Number((endRssMb - startRssMb).toFixed(2));
    services[service] = {
      startRssMb,
      peakRssMb,
      endRssMb,
      growthMb,
      peakCpuPercent,
      cpuPercentP95,
      samples: values.length,
    };
    if (growthMb > maxGrowthMb) {
      failures.push(
        `${service} RSS grew ${growthMb}MB > ${maxGrowthMb}MB budget`,
      );
    }
  }
  return {
    status: failures.length === 0 ? "PASS" : "FAIL",
    maxGrowthMb,
    services,
    failures,
  };
}

export function evaluateQueueDrain({
  enqueued,
  counts = {},
  waitSamplesMs = [],
  serviceSamplesMs = [],
  elapsedMs = 0,
  budget = DEFAULT_SLO_BUDGETS.queueDrain,
}) {
  const failures = [];
  const stateCounts =
    counts && typeof counts === "object" && !Array.isArray(counts)
      ? counts
      : {};
  if (stateCounts !== counts)
    failures.push("invalid queue state count telemetry");
  const count = (value, name) => {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      failures.push(`invalid ${name} telemetry`);
      return 0;
    }
    return value;
  };
  const completed = count(stateCounts.completed, "completed job count");
  const failed = count(stateCounts.failed, "failed job count");
  const missing = count(stateCounts.missing, "missing job count");
  const actualEnqueued = count(enqueued, "enqueued job count");
  const elapsed = elapsedMs;
  if (
    typeof elapsed !== "number" ||
    !Number.isFinite(elapsed) ||
    elapsed <= 0
  ) {
    failures.push("invalid queue elapsed-time telemetry");
  }
  if (actualEnqueued < (budget.minJobs ?? MIN_QUEUE_SAMPLES)) {
    failures.push(
      `queue samples ${actualEnqueued} below ${budget.minJobs ?? MIN_QUEUE_SAMPLES}`,
    );
  }
  const samples = (values, name) => {
    if (!Array.isArray(values)) {
      failures.push(`invalid ${name} telemetry`);
      return [];
    }
    const valid = values.filter(
      (value) => Number.isFinite(value) && value >= 0,
    );
    if (valid.length !== values.length)
      failures.push(`invalid ${name} telemetry`);
    if (valid.length !== actualEnqueued) {
      failures.push(
        `${name} samples ${valid.length} != enqueued ${actualEnqueued}`,
      );
    }
    return valid;
  };
  const waits = samples(waitSamplesMs, "queue wait");
  const services = samples(serviceSamplesMs, "queue service");
  const waitP50P95P99Ms =
    waits.length === actualEnqueued
      ? [0.5, 0.95, 0.99].map((p) => calculatePercentile(waits, p))
      : [];
  const serviceP50P95P99Ms =
    services.length === actualEnqueued
      ? [0.5, 0.95, 0.99].map((p) => calculatePercentile(services, p))
      : [];
  const waitP95Ms = waitP50P95P99Ms[1] ?? null;
  const serviceP95Ms = serviceP50P95P99Ms[1] ?? null;
  if (waitP95Ms === null) failures.push("queue wait p95 unavailable");
  if (serviceP95Ms === null) failures.push("queue service p95 unavailable");
  if (completed !== actualEnqueued) {
    failures.push(`completed ${completed} != enqueued ${actualEnqueued}`);
  }
  if (failed > budget.maxFailedJobs) {
    failures.push(`failed jobs ${failed} > ${budget.maxFailedJobs}`);
  }
  if (missing > budget.maxMissingJobs) {
    failures.push(`missing jobs ${missing} > ${budget.maxMissingJobs}`);
  }
  if (waitP95Ms !== null && waitP95Ms > budget.p95WaitMs) {
    failures.push(`queue wait p95 ${waitP95Ms}ms > ${budget.p95WaitMs}ms`);
  }
  if (serviceP95Ms !== null && serviceP95Ms > budget.p95ServiceMs) {
    failures.push(
      `queue service p95 ${serviceP95Ms}ms > ${budget.p95ServiceMs}ms`,
    );
  }
  if (
    Object.values(stateCounts).some(
      (value) => !Number.isSafeInteger(value) || value < 0,
    )
  ) {
    failures.push("invalid queue state count telemetry");
  }
  if (
    Object.values(stateCounts).reduce((sum, value) => sum + value, 0) !==
    actualEnqueued
  ) {
    failures.push("queue state counts do not match enqueued jobs");
  }
  return {
    status: failures.length === 0 ? "PASS" : "FAIL",
    enqueued: actualEnqueued,
    completed,
    failed,
    missing,
    elapsedMs: Number.isFinite(elapsed) ? Number(elapsed.toFixed(2)) : null,
    drainRps:
      Number.isFinite(elapsed) && elapsed > 0
        ? Number(((completed * 1000) / elapsed).toFixed(2))
        : 0,
    waitP50P95P99Ms,
    serviceP50P95P99Ms,
    failures,
  };
}
