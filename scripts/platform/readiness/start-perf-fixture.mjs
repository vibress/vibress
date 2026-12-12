#!/usr/bin/env node
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inspectAndValidatePerfFixtureResources } from "./teardown-perf-fixture.mjs";
import {
  resolveDockerRuntime,
  validateDockerSelectionEnvironment,
  validatePerfFixtureIdentity,
  validateReadinessPort,
  validateRenderedPerfComposeConfig,
} from "./perf-profiles.mjs";
import {
  inspectDockerSocketOwner,
  resolveDockerCli,
} from "./docker-runtime.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const CONFIG_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function readStartupInput(env) {
  if (!env || typeof env !== "object") {
    throw new Error(
      "Invalid disposable performance fixture startup environment",
    );
  }
  if (env.READINESS_PERF_START_CONFIRM !== "isolated-local-fixture") {
    throw new Error(
      "Set READINESS_PERF_START_CONFIRM=isolated-local-fixture to start the perf fixture",
    );
  }
  const fixtureId = env.READINESS_PERF_FIXTURE_ID?.trim() ?? "";
  const composeProject = env.READINESS_COMPOSE_PROJECT?.trim() ?? "";
  validatePerfFixtureIdentity({ fixtureId, composeProject });
  const ports = [
    validateReadinessPort(env.READINESS_TLS_PORT, "READINESS_TLS_PORT"),
    validateReadinessPort(env.READINESS_PG_PORT, "READINESS_PG_PORT"),
    validateReadinessPort(env.READINESS_REDIS_PORT, "READINESS_REDIS_PORT"),
  ];
  if (new Set(ports).size !== ports.length) {
    throw new Error(
      "Readiness TLS, PostgreSQL, and Redis ports must be unique",
    );
  }
  const readinessDir = env.READINESS_DIR;
  const envFile = env.READINESS_ENV_FILE;
  if (
    typeof readinessDir !== "string" ||
    !path.isAbsolute(readinessDir) ||
    readinessDir.includes("\0") ||
    typeof envFile !== "string" ||
    !path.isAbsolute(envFile) ||
    envFile.includes("\0")
  ) {
    throw new Error(
      "READINESS_DIR and READINESS_ENV_FILE must be absolute paths",
    );
  }
  if (
    typeof env.READINESS_DOCKER_CONTEXT !== "string" ||
    !/^[A-Za-z0-9_.-]+$/.test(env.READINESS_DOCKER_CONTEXT) ||
    typeof env.READINESS_APPROVED_DOCKER_ENGINE_ID !== "string" ||
    !env.READINESS_APPROVED_DOCKER_ENGINE_ID.trim()
  ) {
    throw new Error(
      "An approved readiness Docker context and Engine ID are required",
    );
  }
  const resolvedReadinessDir = path.resolve(readinessDir);
  const resolvedEnvFile = path.resolve(envFile);
  if (
    isWithin(REPO_ROOT, resolvedReadinessDir) ||
    isWithin(REPO_ROOT, resolvedEnvFile)
  ) {
    throw new Error(
      "Readiness fixture paths must remain outside the repository",
    );
  }
  return {
    fixtureId,
    composeProject,
    readinessDir: resolvedReadinessDir,
    envFile: resolvedEnvFile,
    dockerContext: env.READINESS_DOCKER_CONTEXT,
    dockerEngineId: env.READINESS_APPROVED_DOCKER_ENGINE_ID.trim(),
    tlsPort: ports[0],
    postgresPort: ports[1],
    redisPort: ports[2],
  };
}

async function verifyPrivatePaths(
  input,
  statPath = lstat,
  realPath = realpath,
) {
  let readinessInfo;
  let envInfo;
  let envParentInfo;
  let canonicalRepoRoot;
  let canonicalReadinessDir;
  let canonicalEnvParent;
  let canonicalEnvFile;
  try {
    [
      canonicalRepoRoot,
      canonicalReadinessDir,
      canonicalEnvParent,
      canonicalEnvFile,
      readinessInfo,
      envInfo,
      envParentInfo,
    ] = await Promise.all([
      realPath(REPO_ROOT),
      realPath(input.readinessDir),
      realPath(path.dirname(input.envFile)),
      realPath(input.envFile),
      statPath(input.readinessDir),
      statPath(input.envFile),
      statPath(path.dirname(input.envFile)),
    ]);
  } catch {
    throw new Error("Unable to verify private readiness fixture paths");
  }
  if (
    isWithin(canonicalRepoRoot, canonicalReadinessDir) ||
    isWithin(canonicalRepoRoot, canonicalEnvParent) ||
    isWithin(canonicalRepoRoot, canonicalEnvFile)
  ) {
    throw new Error(
      "Readiness fixture paths must remain outside the repository",
    );
  }
  if (
    readinessInfo.isSymbolicLink() ||
    !readinessInfo.isDirectory() ||
    (readinessInfo.mode & 0o077) !== 0 ||
    envParentInfo.isSymbolicLink() ||
    !envParentInfo.isDirectory() ||
    (envParentInfo.mode & 0o077) !== 0 ||
    envInfo.isSymbolicLink() ||
    !envInfo.isFile() ||
    (envInfo.mode & 0o077) !== 0 ||
    (envInfo.mode & 0o400) === 0
  ) {
    throw new Error(
      "READINESS_DIR and the fixture env-file must be private; env-file must be a regular non-symlink file",
    );
  }
  // Keep the supplied absolute spelling for Compose interpolation; containment above uses real paths.
  return input;
}

async function defaultResolveRuntime(env, dependencies) {
  const dockerCliResolver = dependencies.dockerCliResolver ?? resolveDockerCli;
  const exec = dependencies.execFileAsync ?? execFileAsync;
  const platform = dependencies.platform ?? process.platform;
  const homeDir = dependencies.homeDir ?? os.homedir();
  const uid = dependencies.uid ?? process.getuid?.();
  const dockerBinary = await dockerCliResolver({
    pathValue: env.PATH ?? process.env.PATH ?? "",
    platform,
    homeDir,
    uid,
    exec,
  });
  return resolveDockerRuntime({
    env,
    platform,
    homeDir,
    uid,
    approvedEngineId: env.READINESS_APPROVED_DOCKER_ENGINE_ID,
    dockerBinary,
    dockerCliResolver,
    execFileAsync: exec,
    ownerResolver: dependencies.ownerResolver ?? inspectDockerSocketOwner,
  });
}

function composeArgs(input, commandArgs) {
  return [
    "compose",
    "-p",
    input.composeProject,
    "--env-file",
    input.envFile,
    "-f",
    "compose.prod.yml",
    "-f",
    "scripts/platform/readiness/compose.yml",
    ...commandArgs,
  ];
}

async function runCompose(runtime, input, commandArgs, timeout) {
  return runtime.runDocker(composeArgs(input, commandArgs), {
    cwd: REPO_ROOT,
    timeout,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
}

export async function startPerfFixture(env = process.env, dependencies = {}) {
  validateDockerSelectionEnvironment(env);
  const input = await (dependencies.verifyPrivatePaths ?? verifyPrivatePaths)(
    readStartupInput(env),
    dependencies.statPath,
    dependencies.realpathPath,
  );
  const runtime = dependencies.resolveRuntime
    ? await dependencies.resolveRuntime(env)
    : await defaultResolveRuntime(env, dependencies);
  if (runtime?.contextName !== input.dockerContext) {
    throw new Error(
      "Active Docker context does not match READINESS_DOCKER_CONTEXT",
    );
  }
  if (runtime?.engineId !== input.dockerEngineId) {
    throw new Error(
      "Resolved Docker Engine does not match READINESS_APPROVED_DOCKER_ENGINE_ID",
    );
  }
  if (
    typeof runtime?.endpoint !== "string" ||
    !runtime.endpoint.startsWith("unix://") ||
    typeof runtime?.runDocker !== "function"
  ) {
    throw new Error(
      "Refusing startup without the configured verified Docker Engine identity",
    );
  }

  const inspectResources =
    dependencies.inspectResources ?? inspectAndValidatePerfFixtureResources;
  const inventory = await inspectResources({
    dockerRuntime: runtime,
    fixtureId: input.fixtureId,
    composeProject: input.composeProject,
    readinessDir: input.readinessDir,
    tlsPort: input.tlsPort,
    postgresPort: input.postgresPort,
    redisPort: input.redisPort,
    allowPartial: true,
  });
  if (
    !inventory ||
    !Array.isArray(inventory.containers) ||
    !Array.isArray(inventory.networks) ||
    !Array.isArray(inventory.volumes) ||
    inventory.containers.length ||
    inventory.networks.length ||
    inventory.volumes.length
  ) {
    throw new Error(
      "Fixture project resources already exist or cannot be verified; refusing startup",
    );
  }

  let configOutput;
  try {
    configOutput = await runCompose(
      runtime,
      input,
      ["config", "--format", "json"],
      CONFIG_TIMEOUT_MS,
    );
  } catch {
    throw new Error(
      "Unable to render performance Compose configuration on the approved Engine",
    );
  }
  let config;
  try {
    config = JSON.parse(configOutput.stdout);
    validateRenderedPerfComposeConfig({
      config,
      fixtureId: input.fixtureId,
      composeProject: input.composeProject,
      tlsPort: input.tlsPort,
      postgresPort: input.postgresPort,
      redisPort: input.redisPort,
      readinessDir: input.readinessDir,
    });
  } catch {
    throw new Error(
      "Refusing startup because the rendered performance Compose topology is invalid",
    );
  }

  try {
    await runCompose(
      runtime,
      input,
      ["up", "-d", "--scale", "api=2", "--scale", "worker=2"],
      START_TIMEOUT_MS,
    );
  } catch {
    throw new Error(
      "Verified performance fixture startup failed; inspect and clean partial resources with the identity-checked teardown helper",
    );
  }
  return {
    status: "STARTED",
    composeProject: input.composeProject,
    engineId: input.dockerEngineId,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void startPerfFixture()
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : "Fixture startup failed"}\n`,
      );
      process.exitCode = 1;
    });
}
