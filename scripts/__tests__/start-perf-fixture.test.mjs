// @vitest-environment node
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { buildExpectedPerfComposeTopology } from "../platform/readiness/perf-profiles.mjs";
import { startPerfFixture } from "../platform/readiness/start-perf-fixture.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const fixtureId = "a1b2c3d4e5f6";
const composeProject = `vibress-perf-${fixtureId}`;
const contextName = "approved-local";
const engineId = "approved-engine";
const homeDir = "/Users/readiness";
const socketPath = `${homeDir}/.docker/run/docker.sock`;
const endpoint = `unix://${socketPath}`;
const dockerBinary = "/test/docker";

async function withPrivateFixture(callback) {
  const readinessDir = await mkdtemp(
    path.join(os.tmpdir(), "vibress-perf-start-"),
  );
  await chmod(readinessDir, 0o700);
  const envFile = path.join(readinessDir, "fixture.env");
  await writeFile(envFile, "SYNTHETIC_FIXTURE=true\n", { mode: 0o600 });
  await chmod(envFile, 0o600);
  try {
    await callback({
      readinessDir,
      envFile,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: homeDir,
        READINESS_PERF_START_CONFIRM: "isolated-local-fixture",
        READINESS_PERF_FIXTURE_ID: fixtureId,
        READINESS_COMPOSE_PROJECT: composeProject,
        READINESS_ENV_FILE: envFile,
        READINESS_DIR: readinessDir,
        READINESS_DOCKER_CONTEXT: contextName,
        READINESS_APPROVED_DOCKER_ENGINE_ID: engineId,
        READINESS_TLS_PORT: "15443",
        READINESS_PG_PORT: "15432",
        READINESS_REDIS_PORT: "16379",
        DATABASE_URL: "postgresql://sensitive-db-url",
        READINESS_CRM_TOKEN: "sensitive-crm-token",
        READINESS_ADMIN_PASSWORD: "sensitive-admin-password",
      },
    });
  } finally {
    await rm(readinessDir, { recursive: true, force: true });
  }
}

function renderedConfig(env) {
  const topology = buildExpectedPerfComposeTopology({
    fixtureId,
    composeProject,
    tlsPort: env.READINESS_TLS_PORT,
    postgresPort: env.READINESS_PG_PORT,
    redisPort: env.READINESS_REDIS_PORT,
    readinessDir: env.READINESS_DIR,
  });
  const serviceConfig = Object.fromEntries(
    topology.map((service) => [
      service.service,
      {
        networks: Object.fromEntries(
          service.networks.map((network) => [
            network.slice(`${composeProject}_`.length),
            {},
          ]),
        ),
        volumes: service.mounts.map((mount) => ({
          type: mount.type,
          source:
            mount.type === "volume"
              ? mount.name.slice(`${composeProject}_`.length)
              : mount.source,
          target: mount.destination,
          read_only: mount.readOnly,
        })),
        ports: service.publishedPorts.map((port) => ({
          target: Number(port.containerPort.split("/")[0]),
          published: port.hostPort,
          host_ip: port.hostIp,
          protocol: "tcp",
        })),
      },
    ]),
  );
  serviceConfig.migrate = { networks: { backend: {} } };
  serviceConfig["crm-setup"] = { networks: { backend: {} } };
  return {
    name: composeProject,
    services: serviceConfig,
    networks: Object.fromEntries(
      ["frontend", "backend", "readiness_ingress"].map((name) => [
        name,
        { name: `${composeProject}_${name}`, internal: true },
      ]),
    ),
    volumes: Object.fromEntries(
      [
        "postgres_data",
        "postgres_wal",
        "redis_data",
        "vibress_content",
        "s3_data",
      ].map((name) => [name, { name: `${composeProject}_${name}` }]),
    ),
  };
}

function runtimeDependencies({
  config,
  context = contextName,
  actualEngineId = engineId,
  driftContextAfterConfig = false,
  beforeCompose,
  beforeUp,
} = {}) {
  const calls = [];
  const events = [];
  const environments = [];
  let activeContext = context;
  const execFileAsync = vi.fn(async (_file, args, options) => {
    calls.push(args);
    environments.push(options.env);
    if (args[0] === "context" && args[1] === "show") {
      return { stdout: `${activeContext}\n` };
    }
    if (args[0] === "context" && args[1] === "inspect") {
      return {
        stdout: JSON.stringify([
          {
            Name: activeContext,
            Endpoints: { docker: { Host: endpoint } },
          },
        ]),
      };
    }
    if (args[0] === "--host" && args[2] === "info") {
      return { stdout: `${actualEngineId}\n` };
    }
    if (args.includes("compose") && args.includes("config")) {
      events.push("config");
      if (beforeCompose) return beforeCompose(args);
      const stdout = JSON.stringify(config);
      if (driftContextAfterConfig) activeContext = "other-local";
      return { stdout };
    }
    if (args.includes("compose") && args.includes("up")) {
      events.push("up");
      if (beforeUp) return beforeUp(args);
      return { stdout: "" };
    }
    throw new Error(`Unexpected Docker command: ${args.join(" ")}`);
  });
  const dependencies = {
    platform: "darwin",
    homeDir,
    uid: 501,
    dockerCliResolver: async () => dockerBinary,
    execFileAsync,
    ownerResolver: async (pathValue) => ({
      pid: 123,
      uid: 501,
      command: "com.docker.backend",
      executable: "/Applications/Docker.app/Contents/MacOS/com.docker.backend",
      socketPath: pathValue,
      codeSignatureValid: true,
      teamIdentifier: "9BNSXJN65R",
    }),
    inspectResources: vi.fn(async () => {
      events.push("inventory");
      return { containers: [], networks: [], volumes: [] };
    }),
  };
  return { calls, events, environments, execFileAsync, dependencies };
}

describe("verified disposable performance fixture startup", () => {
  it("refuses missing startup confirmation before resolving Docker", async () => {
    await withPrivateFixture(async ({ env }) => {
      const resolveRuntime = vi.fn();
      await expect(
        startPerfFixture(
          { ...env, READINESS_PERF_START_CONFIRM: "" },
          { resolveRuntime },
        ),
      ).rejects.toThrow(/READINESS_PERF_START_CONFIRM/);
      expect(resolveRuntime).not.toHaveBeenCalled();
    });
  });

  it("refuses Docker selection overrides before Compose", async () => {
    await withPrivateFixture(async ({ env }) => {
      const resolveRuntime = vi.fn();
      await expect(
        startPerfFixture(
          { ...env, DOCKER_CONTEXT: "unapproved" },
          { resolveRuntime },
        ),
      ).rejects.toThrow(/Docker environment override/);
      expect(resolveRuntime).not.toHaveBeenCalled();
    });
  });

  it("refuses an active context that differs from the approved readiness context", async () => {
    await withPrivateFixture(async ({ env }) => {
      const runtime = runtimeDependencies({ context: "other-local" });
      await expect(startPerfFixture(env, runtime.dependencies)).rejects.toThrow(
        /context/i,
      );
      expect(runtime.calls.some((args) => args.includes("compose"))).toBe(
        false,
      );
    });
  });

  it("refuses an Engine ID mismatch before Compose", async () => {
    await withPrivateFixture(async ({ env }) => {
      const runtime = runtimeDependencies({ actualEngineId: "foreign-engine" });
      await expect(startPerfFixture(env, runtime.dependencies)).rejects.toThrow(
        /Engine ID mismatch/,
      );
      expect(runtime.calls.some((args) => args.includes("compose"))).toBe(
        false,
      );
    });
  });

  it("refuses a symlinked fixture env-file before resolving Docker", async () => {
    await withPrivateFixture(async ({ readinessDir, envFile, env }) => {
      const target = path.join(readinessDir, "target.env");
      const link = path.join(readinessDir, "linked.env");
      await writeFile(target, "SYNTHETIC_FIXTURE=true\n", { mode: 0o600 });
      await chmod(target, 0o600);
      await symlink(target, link);
      const resolveRuntime = vi.fn();
      await expect(
        startPerfFixture(
          { ...env, READINESS_ENV_FILE: link },
          { resolveRuntime },
        ),
      ).rejects.toThrow(/env.file/i);
      expect(resolveRuntime).not.toHaveBeenCalled();
      expect(envFile).not.toBe(link);
    });
  });

  it("refuses fixture paths reached through a symlinked ancestor into the repository", async () => {
    await withPrivateFixture(async ({ env }) => {
      const repoFixtureRoot = await mkdtemp(
        path.join(repoRoot, ".perf-start-repository-path-"),
      );
      const aliasRoot = await mkdtemp(
        path.join(os.tmpdir(), "vibress-perf-start-alias-"),
      );
      try {
        const repositoryReadinessDir = path.join(repoFixtureRoot, "fixture");
        await mkdir(repositoryReadinessDir, { mode: 0o700 });
        await chmod(repoFixtureRoot, 0o700);
        await chmod(repositoryReadinessDir, 0o700);
        const repositoryEnvFile = path.join(
          repositoryReadinessDir,
          "fixture.env",
        );
        await writeFile(repositoryEnvFile, "SYNTHETIC_FIXTURE=true\n", {
          mode: 0o600,
        });
        await chmod(repositoryEnvFile, 0o600);

        const alias = path.join(aliasRoot, "checkout-alias");
        await symlink(repoFixtureRoot, alias);
        const resolveRuntime = vi.fn();
        await expect(
          startPerfFixture(
            {
              ...env,
              READINESS_DIR: path.join(alias, "fixture"),
              READINESS_ENV_FILE: path.join(alias, "fixture", "fixture.env"),
            },
            { resolveRuntime },
          ),
        ).rejects.toThrow(/repository/i);
        expect(resolveRuntime).not.toHaveBeenCalled();
      } finally {
        await Promise.all([
          rm(repoFixtureRoot, { recursive: true, force: true }),
          rm(aliasRoot, { recursive: true, force: true }),
        ]);
      }
    });
  });

  it("refuses a group/world-readable fixture env-file before resolving Docker", async () => {
    await withPrivateFixture(async ({ envFile, env }) => {
      await chmod(envFile, 0o644);
      const resolveRuntime = vi.fn();
      await expect(startPerfFixture(env, { resolveRuntime })).rejects.toThrow(
        /env.file/i,
      );
      expect(resolveRuntime).not.toHaveBeenCalled();
    });
  });

  it("refuses a rendered config that cannot be parsed without leaking it", async () => {
    await withPrivateFixture(async ({ env }) => {
      const runtime = runtimeDependencies({
        beforeCompose: async () => ({
          stdout: "sensitive-rendered-config",
        }),
      });
      await expect(
        startPerfFixture(env, runtime.dependencies),
      ).rejects.not.toThrow(/sensitive-rendered-config/);
      expect(runtime.events).toEqual(["inventory", "config"]);
      expect(runtime.events).not.toContain("up");
    });
  });

  it("refuses a pre-existing fixture project before Compose", async () => {
    await withPrivateFixture(async ({ env }) => {
      const runtime = runtimeDependencies();
      runtime.dependencies.inspectResources = vi.fn(async () => {
        runtime.events.push("inventory");
        return {
          containers: [{ Id: "old-fixture-container" }],
          networks: [],
          volumes: [],
        };
      });
      await expect(startPerfFixture(env, runtime.dependencies)).rejects.toThrow(
        /already exist|existing/i,
      );
      expect(runtime.events).toEqual(["inventory"]);
      expect(runtime.calls.some((args) => args.includes("compose"))).toBe(
        false,
      );
    });
  });

  it("refuses rendered topology mismatches before Compose startup", async () => {
    await withPrivateFixture(async ({ env }) => {
      const config = renderedConfig(env);
      config.networks.frontend.internal = false;
      const runtime = runtimeDependencies({ config });
      await expect(startPerfFixture(env, runtime.dependencies)).rejects.toThrow(
        /rendered.*topology/i,
      );
      expect(runtime.events).toEqual(["inventory", "config"]);
      expect(runtime.events).not.toContain("up");
    });
  });

  it("revalidates the Engine after rendering and refuses startup on context drift", async () => {
    await withPrivateFixture(async ({ env }) => {
      const runtime = runtimeDependencies({
        config: renderedConfig(env),
        driftContextAfterConfig: true,
      });
      await expect(startPerfFixture(env, runtime.dependencies)).rejects.toThrow(
        /startup failed/i,
      );
      expect(runtime.events).toEqual(["inventory", "config"]);
      expect(runtime.calls.some((args) => args.includes("up"))).toBe(false);
    });
  });

  it("renders and validates before invoking the exact pinned Compose startup", async () => {
    await withPrivateFixture(async ({ env }) => {
      const runtime = runtimeDependencies({ config: renderedConfig(env) });
      const result = await startPerfFixture(env, runtime.dependencies);
      expect(result).toEqual({
        status: "STARTED",
        composeProject,
        engineId,
      });
      expect(runtime.events).toEqual(["inventory", "config", "up"]);
      const composeCalls = runtime.calls.filter((args) =>
        args.includes("compose"),
      );
      expect(composeCalls).toEqual([
        [
          "--host",
          endpoint,
          "compose",
          "-p",
          composeProject,
          "--env-file",
          env.READINESS_ENV_FILE,
          "-f",
          "compose.prod.yml",
          "-f",
          "scripts/platform/readiness/compose.yml",
          "config",
          "--format",
          "json",
        ],
        [
          "--host",
          endpoint,
          "compose",
          "-p",
          composeProject,
          "--env-file",
          env.READINESS_ENV_FILE,
          "-f",
          "compose.prod.yml",
          "-f",
          "scripts/platform/readiness/compose.yml",
          "up",
          "-d",
          "--scale",
          "api=2",
          "--scale",
          "worker=2",
        ],
      ]);
      expect(
        runtime.environments.every(
          (dockerEnv) =>
            !Object.hasOwn(dockerEnv, "DATABASE_URL") &&
            !Object.hasOwn(dockerEnv, "READINESS_CRM_TOKEN") &&
            !Object.hasOwn(dockerEnv, "READINESS_ADMIN_PASSWORD"),
        ),
      ).toBe(true);
      expect(runtime.dependencies.inspectResources).toHaveBeenCalledWith(
        expect.objectContaining({
          fixtureId,
          composeProject,
          allowPartial: true,
        }),
      );
    });
  });

  it("does not expose rendered output when Compose startup fails", async () => {
    await withPrivateFixture(async ({ env }) => {
      const runtime = runtimeDependencies({
        config: renderedConfig(env),
        beforeUp: async () => {
          throw new Error("secret from compose failure");
        },
      });
      await expect(
        startPerfFixture(env, runtime.dependencies),
      ).rejects.not.toThrow(/secret from compose failure/);
      expect(runtime.events).toEqual(["inventory", "config", "up"]);
    });
  });
});