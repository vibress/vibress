#!/usr/bin/env node
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  resolveDockerRuntime,
  validateOwnedPerfResourceInventory,
  validatePerfFixtureIdentity,
  validateReadinessPort,
  withTimeout,
} from "./perf-profiles.mjs";
import {
  inspectDockerSocketOwner,
  resolveDockerCli,
} from "./docker-runtime.mjs";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 10_000;
const FIXTURE_VOLUME_NAMES = [
  "postgres_data",
  "postgres_wal",
  "redis_data",
  "vibress_content",
  "s3_data",
];
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (
      !flag?.startsWith("--") ||
      typeof value !== "string" ||
      !value ||
      values.has(flag)
    ) {
      throw new Error("Invalid teardown helper arguments");
    }
    values.set(flag, value);
  }
  const required = [
    "--fixture-id",
    "--project",
    "--context",
    "--endpoint",
    "--engine-id",
    "--docker-binary",
    "--readiness-dir",
    "--tls-port",
    "--postgres-port",
    "--redis-port",
  ];
  if (
    values.size !== required.length ||
    required.some((flag) => !values.has(flag))
  ) {
    throw new Error("Incomplete teardown helper arguments");
  }
  return {
    fixtureId: values.get("--fixture-id"),
    composeProject: values.get("--project"),
    dockerContext: values.get("--context"),
    dockerEndpoint: values.get("--endpoint"),
    dockerEngineId: values.get("--engine-id"),
    dockerBinary: values.get("--docker-binary"),
    readinessDir: values.get("--readiness-dir"),
    tlsPort: values.get("--tls-port"),
    postgresPort: values.get("--postgres-port"),
    redisPort: values.get("--redis-port"),
  };
}

function validateTeardownInput(input) {
  validatePerfFixtureIdentity(input);
  if (
    typeof input.dockerContext !== "string" ||
    !/^[A-Za-z0-9_.-]+$/.test(input.dockerContext) ||
    typeof input.dockerEndpoint !== "string" ||
    !input.dockerEndpoint.startsWith("unix://") ||
    input.dockerEndpoint.includes("\0") ||
    typeof input.dockerEngineId !== "string" ||
    !input.dockerEngineId.trim() ||
    typeof input.dockerBinary !== "string" ||
    !path.isAbsolute(input.dockerBinary) ||
    typeof input.readinessDir !== "string" ||
    !path.isAbsolute(input.readinessDir)
  ) {
    throw new Error("Invalid verified disposable fixture teardown identity");
  }
  const ports = [
    validateReadinessPort(input.tlsPort, "READINESS_TLS_PORT"),
    validateReadinessPort(input.postgresPort, "READINESS_PG_PORT"),
    validateReadinessPort(input.redisPort, "READINESS_REDIS_PORT"),
  ];
  if (new Set(ports).size !== ports.length) {
    throw new Error("Readiness teardown ports must be unique");
  }
}

async function defaultResolveDockerRuntime(
  input,
  { resolveCli = resolveDockerCli, resolveDaemon = resolveDockerRuntime } = {},
) {
  const dockerBinary = await resolveCli();
  if (dockerBinary !== input.dockerBinary) {
    throw new Error("Refusing unverified Docker CLI identity");
  }
  return resolveDaemon({
    env: {
      ...process.env,
      READINESS_APPROVED_DOCKER_ENGINE_ID: input.dockerEngineId,
    },
    approvedEngineId: input.dockerEngineId,
    dockerBinary,
    dockerCliResolver: resolveCli,
    execFileAsync,
    ownerResolver: inspectDockerSocketOwner,
  });
}

function assertSameRuntime(runtime, input) {
  if (
    runtime.contextName !== input.dockerContext ||
    runtime.endpoint !== input.dockerEndpoint ||
    runtime.engineId !== input.dockerEngineId
  ) {
    throw new Error(
      "Refusing Docker context, endpoint, or Engine identity drift",
    );
  }
}

async function runDocker(runtime, args, label) {
  return withTimeout(
    runtime.runDocker(args, {
      cwd: REPO_ROOT,
      timeout: TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    }),
    TIMEOUT_MS + 1000,
    label,
  );
}

function lines(stdout) {
  return String(stdout ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
}

async function inspectInventory(runtime, composeProject) {
  const projectLabel = `label=com.docker.compose.project=${composeProject}`;
  const [
    allContainerIdOutput,
    projectContainerIds,
    namedContainerIds,
    projectNetworkIds,
    namedNetworkIds,
    projectVolumeNames,
    namedVolumeNames,
  ] = await Promise.all([
    runDocker(
      runtime,
      ["ps", "--all", "--quiet"],
      "Docker Engine-wide container listing",
    ),
    runDocker(
      runtime,
      ["ps", "--all", "--quiet", "--filter", projectLabel],
      "Docker project container listing",
    ),
    runDocker(
      runtime,
      ["ps", "--all", "--quiet", "--filter", `name=${composeProject}-`],
      "Docker fixture-name container listing",
    ),
    runDocker(
      runtime,
      ["network", "ls", "--quiet", "--filter", projectLabel],
      "Docker project network listing",
    ),
    runDocker(
      runtime,
      ["network", "ls", "--quiet", "--filter", `name=${composeProject}_`],
      "Docker fixture-name network listing",
    ),
    runDocker(
      runtime,
      ["volume", "ls", "--quiet", "--filter", projectLabel],
      "Docker project volume listing",
    ),
    runDocker(
      runtime,
      ["volume", "ls", "--quiet", "--filter", `name=${composeProject}_`],
      "Docker fixture-name volume listing",
    ),
  ]);
  const allContainerIds = lines(allContainerIdOutput.stdout);
  const volumeConsumerOutputs = await Promise.all(
    FIXTURE_VOLUME_NAMES.map((name) =>
      runDocker(
        runtime,
        [
          "ps",
          "--all",
          "--quiet",
          "--filter",
          `volume=${composeProject}_${name}`,
        ],
        `Docker ${name} volume consumer listing`,
      ),
    ),
  );
  const containerIds = [
    ...new Set([
      ...lines(projectContainerIds.stdout),
      ...lines(namedContainerIds.stdout),
      ...volumeConsumerOutputs.flatMap(({ stdout }) => lines(stdout)),
    ]),
  ];
  const networkIds = [
    ...new Set([
      ...lines(projectNetworkIds.stdout),
      ...lines(namedNetworkIds.stdout),
    ]),
  ];
  const volumeNames = [
    ...new Set([
      ...lines(projectVolumeNames.stdout),
      ...lines(namedVolumeNames.stdout),
    ]),
  ];
  const [containerResult, allContainerResult, networkResult, volumeResult] =
    await Promise.all([
      containerIds.length
        ? runDocker(
            runtime,
            ["inspect", ...containerIds],
            "Docker project container inspection",
          )
        : { stdout: "[]" },
      allContainerIds.length
        ? runDocker(
            runtime,
            ["inspect", ...allContainerIds],
            "Docker Engine-wide container mount inspection",
          )
        : { stdout: "[]" },
      networkIds.length
        ? runDocker(
            runtime,
            ["network", "inspect", ...networkIds],
            "Docker project network inspection",
          )
        : { stdout: "[]" },
      volumeNames.length
        ? runDocker(
            runtime,
            ["volume", "inspect", ...volumeNames],
            "Docker project volume inspection",
          )
        : { stdout: "[]" },
    ]);
  const allContainers = JSON.parse(allContainerResult.stdout);
  return {
    containers: JSON.parse(containerResult.stdout),
    allContainers,
    networks: JSON.parse(networkResult.stdout),
    volumes: JSON.parse(volumeResult.stdout),
  };
}

export async function inspectAndValidatePerfFixtureResources({
  dockerRuntime,
  fixtureId,
  composeProject,
  readinessDir,
  tlsPort,
  postgresPort,
  redisPort,
  allowPartial = false,
}) {
  const inventory = await inspectInventory(dockerRuntime, composeProject);
  validateOwnedPerfResourceInventory({
    ...inventory,
    fixtureId,
    composeProject,
    readinessDir,
    tlsPort,
    postgresPort,
    redisPort,
    allowPartial,
  });
  return inventory;
}

async function resolveAndCheck(input, resolveRuntime) {
  const runtime = await resolveRuntime(input);
  assertSameRuntime(runtime, input);
  return runtime;
}

export async function teardownPerfFixture(input, dependencies = {}) {
  validateTeardownInput(input);
  const resolveRuntime =
    dependencies.resolveRuntime ??
    ((options) =>
      defaultResolveDockerRuntime(options, {
        resolveCli: dependencies.resolveDockerCli,
        resolveDaemon: dependencies.resolveDockerRuntime,
      }));
  if (typeof resolveRuntime !== "function") {
    throw new Error("Docker runtime verification is unavailable");
  }

  const initialRuntime = await resolveAndCheck(input, resolveRuntime);
  await inspectAndValidatePerfFixtureResources({
    dockerRuntime: initialRuntime,
    fixtureId: input.fixtureId,
    composeProject: input.composeProject,
    readinessDir: input.readinessDir,
    tlsPort: input.tlsPort,
    postgresPort: input.postgresPort,
    redisPort: input.redisPort,
    allowPartial: true,
  });

  const inventoryRuntime = await resolveAndCheck(input, resolveRuntime);
  const inventory = await inspectAndValidatePerfFixtureResources({
    dockerRuntime: inventoryRuntime,
    fixtureId: input.fixtureId,
    composeProject: input.composeProject,
    readinessDir: input.readinessDir,
    tlsPort: input.tlsPort,
    postgresPort: input.postgresPort,
    redisPort: input.redisPort,
    allowPartial: true,
  });
  if (inventory.containers.length) {
    const teardownRuntime = await resolveAndCheck(input, resolveRuntime);
    await runDocker(
      teardownRuntime,
      ["rm", "--force", ...inventory.containers.map(({ Id }) => Id)],
      "Disposable fixture container removal",
    );
  }

  const networkInventory = await inspectAndValidatePerfFixtureResources({
    dockerRuntime: await resolveAndCheck(input, resolveRuntime),
    fixtureId: input.fixtureId,
    composeProject: input.composeProject,
    readinessDir: input.readinessDir,
    tlsPort: input.tlsPort,
    postgresPort: input.postgresPort,
    redisPort: input.redisPort,
    allowPartial: true,
  });
  if (networkInventory.containers.length) {
    throw new Error(
      "Disposable fixture containers remain before network removal",
    );
  }
  if (networkInventory.networks.length) {
    const networkRuntime = await resolveAndCheck(input, resolveRuntime);
    await runDocker(
      networkRuntime,
      ["network", "rm", ...networkInventory.networks.map(({ Id }) => Id)],
      "Disposable fixture network removal",
    );
  }

  const volumeInventory = await inspectAndValidatePerfFixtureResources({
    dockerRuntime: await resolveAndCheck(input, resolveRuntime),
    fixtureId: input.fixtureId,
    composeProject: input.composeProject,
    readinessDir: input.readinessDir,
    tlsPort: input.tlsPort,
    postgresPort: input.postgresPort,
    redisPort: input.redisPort,
    allowPartial: true,
  });
  if (volumeInventory.containers.length || volumeInventory.networks.length) {
    throw new Error(
      "Disposable fixture containers or networks remain before volume removal",
    );
  }
  if (volumeInventory.volumes.length) {
    const volumeRuntime = await resolveAndCheck(input, resolveRuntime);
    await runDocker(
      volumeRuntime,
      ["volume", "rm", ...volumeInventory.volumes.map(({ Name }) => Name)],
      "Disposable fixture volume removal",
    );
  }

  const finalRuntime = await resolveAndCheck(input, resolveRuntime);
  const finalInventory = await inspectAndValidatePerfFixtureResources({
    dockerRuntime: finalRuntime,
    fixtureId: input.fixtureId,
    composeProject: input.composeProject,
    readinessDir: input.readinessDir,
    tlsPort: input.tlsPort,
    postgresPort: input.postgresPort,
    redisPort: input.redisPort,
    allowPartial: true,
  });
  if (
    finalInventory.containers.length ||
    finalInventory.networks.length ||
    finalInventory.volumes.length
  ) {
    throw new Error(
      "Disposable fixture resources remain after Engine teardown",
    );
  }
  return { status: "PASS", composeProject: input.composeProject };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void (async () => {
    try {
      const input = parseArgs(process.argv.slice(2));
      validateTeardownInput(input);
      const result = await teardownPerfFixture(input);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
  })();
}
