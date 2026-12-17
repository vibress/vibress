// @vitest-environment node
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import * as perfProfiles from "../platform/readiness/perf-profiles.mjs";
import {
  inspectDockerSocketOwner,
  resolveDockerCli,
} from "../platform/readiness/docker-runtime.mjs";

const dockerIntegrationEnabled =
  process.env.READINESS_PERF_DOCKER_INTEGRATION === "1";

const {
  DEFAULT_SLO_BUDGETS,
  WORKLOAD_PROFILES,
  calculatePercentile,
  collectHardwareProfile,
  evaluateMemoryDrift,
  evaluateQueueDrain,
  summarizeAutocannonResult,
  validateDisposableDatabaseUrl,
  validateLoopbackUrl,
} = perfProfiles;

describe("M08-E03 readiness performance profiles and evaluators", () => {
  const fixtureId = "a1b2c3d4e5f6";
  const composeProject = `vibress-perf-${fixtureId}`;

  function renderedPerfComposeConfig() {
    const contentMounts = [
      { type: "volume", source: "vibress_content", target: "/repo/content" },
      {
        type: "volume",
        source: "vibress_content",
        target: "/repo/apps/api/content",
      },
    ];
    const backend = { backend: {} };
    const frontend = { frontend: {} };
    const frontendBackend = { frontend: {}, backend: {} };
    return {
      name: composeProject,
      networks: {
        frontend: {
          name: `${composeProject}_frontend`,
          internal: true,
        },
        backend: {
          name: `${composeProject}_backend`,
          internal: true,
        },
        readiness_ingress: {
          name: `${composeProject}_readiness_ingress`,
          internal: true,
        },
      },
      volumes: Object.fromEntries(
        [
          "postgres_data",
          "postgres_wal",
          "redis_data",
          "vibress_content",
          "s3_data",
        ].map((name) => [name, { name: `${composeProject}_${name}` }]),
      ),
      services: {
        api: {
          networks: frontendBackend,
          volumes: contentMounts,
        },
        worker: {
          networks: frontendBackend,
          volumes: contentMounts,
        },
        web: { networks: frontend, volumes: contentMounts },
        admin: { networks: frontend },
        portal: { networks: frontend },
        gateway: {
          networks: { frontend: {}, readiness_ingress: {} },
          volumes: [
            {
              type: "bind",
              source: fileURLToPath(
                new URL(
                  "../platform/readiness/gateway.conf.template",
                  import.meta.url,
                ),
              ),
              target: "/etc/nginx/templates/default.conf.template",
              read_only: true,
            },
            {
              type: "bind",
              source: "/private/fixture/tls",
              target: "/etc/nginx/readiness-tls",
              read_only: true,
            },
          ],
          ports: [
            {
              target: 8443,
              published: "15443",
              host_ip: "127.0.0.1",
              protocol: "tcp",
            },
          ],
        },
        postgres: {
          networks: backend,
          volumes: [
            {
              type: "volume",
              source: "postgres_data",
              target: "/var/lib/postgresql/data",
            },
            {
              type: "volume",
              source: "postgres_wal",
              target: "/var/lib/postgresql/wal_archive",
            },
          ],
          ports: [
            {
              target: 5432,
              published: "15432",
              host_ip: "127.0.0.1",
              protocol: "tcp",
            },
          ],
        },
        redis: {
          networks: backend,
          volumes: [{ type: "volume", source: "redis_data", target: "/data" }],
          ports: [
            {
              target: 6379,
              published: "16379",
              host_ip: "127.0.0.1",
              protocol: "tcp",
            },
          ],
        },
        s3: {
          networks: backend,
          volumes: [{ type: "volume", source: "s3_data", target: "/data" }],
        },
        mailpit: { networks: backend },
        crm: { networks: frontendBackend },
        migrate: { networks: backend },
        "crm-setup": { networks: backend },
      },
    };
  }

  function ownedContainer(service, port, hostPort) {
    const networks = {
      gateway: [
        `${composeProject}_frontend`,
        `${composeProject}_readiness_ingress`,
      ],
      postgres: [`${composeProject}_backend`],
      redis: [`${composeProject}_backend`],
    }[service] ?? [`${composeProject}_frontend`];
    return {
      Id: `${service}-container`,
      Name: `/${composeProject}-${service}-1`,
      Config: {
        Labels: {
          "com.docker.compose.project": composeProject,
          "com.docker.compose.service": service,
          "com.docker.compose.container-number": "1",
        },
      },
      State: { Running: true },
      Mounts:
        service === "postgres"
          ? [
              {
                Type: "volume",
                Name: `${composeProject}_postgres_data`,
                Destination: "/var/lib/postgresql/data",
                RW: true,
              },
              {
                Type: "volume",
                Name: `${composeProject}_postgres_wal`,
                Destination: "/var/lib/postgresql/wal_archive",
                RW: true,
              },
            ]
          : service === "redis"
            ? [
                {
                  Type: "volume",
                  Name: `${composeProject}_redis_data`,
                  Destination: "/data",
                  RW: true,
                },
              ]
            : [],
      NetworkSettings: {
        Networks: Object.fromEntries(networks.map((network) => [network, {}])),
        Ports: port
          ? {
              [`${port}/tcp`]: [
                { HostIp: "127.0.0.1", HostPort: String(hostPort) },
              ],
            }
          : {},
      },
    };
  }

  function expectedOwnedServices(...services) {
    const topology = {
      gateway: {
        replicas: 1,
        networks: [
          `${composeProject}_frontend`,
          `${composeProject}_readiness_ingress`,
        ],
        mounts: [],
        publishedPorts: [
          {
            containerPort: "8443/tcp",
            hostIp: "127.0.0.1",
            hostPort: "55210",
          },
        ],
      },
      postgres: {
        replicas: 1,
        networks: [`${composeProject}_backend`],
        mounts: [
          {
            type: "volume",
            name: `${composeProject}_postgres_data`,
            destination: "/var/lib/postgresql/data",
            readOnly: false,
          },
          {
            type: "volume",
            name: `${composeProject}_postgres_wal`,
            destination: "/var/lib/postgresql/wal_archive",
            readOnly: false,
          },
        ],
        publishedPorts: [
          {
            containerPort: "5432/tcp",
            hostIp: "127.0.0.1",
            hostPort: "55432",
          },
        ],
      },
      redis: {
        replicas: 1,
        networks: [`${composeProject}_backend`],
        mounts: [
          {
            type: "volume",
            name: `${composeProject}_redis_data`,
            destination: "/data",
            readOnly: false,
          },
        ],
        publishedPorts: [
          {
            containerPort: "6379/tcp",
            hostIp: "127.0.0.1",
            hostPort: "56379",
          },
        ],
      },
    };
    return services.map((service) => ({ service, ...topology[service] }));
  }

  function inspectedContainersFromTopology(topology) {
    return topology.flatMap((expected) =>
      Array.from({ length: expected.replicas }, (_, index) => {
        const replica = index + 1;
        return {
          Id: `${expected.service}-container-${replica}`,
          Name: `/${composeProject}-${expected.service}-${replica}`,
          Config: {
            Labels: {
              "com.docker.compose.project": composeProject,
              "com.docker.compose.service": expected.service,
              "com.docker.compose.container-number": String(replica),
            },
          },
          State: { Running: true },
          Mounts: expected.mounts.map((mount) => ({
            Type: mount.type,
            ...(mount.name ? { Name: mount.name } : {}),
            ...(mount.source ? { Source: mount.source } : {}),
            Destination: mount.destination,
            RW: !mount.readOnly,
          })),
          NetworkSettings: {
            Networks: Object.fromEntries(
              expected.networks.map((network) => [network, {}]),
            ),
            Ports: {
              ...Object.fromEntries(
                expected.publishedPorts.map((port) => [
                  port.containerPort,
                  [{ HostIp: port.hostIp, HostPort: port.hostPort }],
                ]),
              ),
              ...(expected.service === "crm" ? { "4100/tcp": null } : {}),
            },
          },
        };
      }),
    );
  }

  it("refuses targets without a unique disposable fixture identity and loopback bindings", () => {
    expect(() => validateLoopbackUrl("https://prod.example.com")).toThrow(
      /loopback/,
    );
    let malformedUrlError = "";
    try {
      validateLoopbackUrl("http://user:secret@[");
    } catch (error) {
      malformedUrlError = error.message;
    }
    expect(malformedUrlError).toBe("Invalid loopback URL");
    expect(() =>
      validateLoopbackUrl("http://user:pass@127.0.0.1:55210"),
    ).toThrow(/credentials/);
    expect(() => validateLoopbackUrl("http://127.0.0.1:5433")).toThrow(/5433/);
    expect(validateLoopbackUrl("http://127.0.0.1:55210").port).toBe("55210");
    expect(validateLoopbackUrl("https://[::1]:55211").hostname).toBe("[::1]");
    expect(() => validateLoopbackUrl("https://localhost:55211")).toThrow(
      /literal loopback/,
    );
    expect(() => validateLoopbackUrl("http://127.0.0.1:55210/other")).toThrow(
      /path/,
    );

    expect(() =>
      validateDisposableDatabaseUrl(
        "postgresql://vibress:vibress@127.0.0.1:5433/vibress_perf_a1b2c3d4e5f6",
        { fixtureId },
      ),
    ).toThrow(/5433/);
    expect(() =>
      validateDisposableDatabaseUrl(
        "postgresql://vibress:vibress@db.prod.local:55212/vibress",
      ),
    ).toThrow(/non-loopback/);
    expect(() =>
      validateDisposableDatabaseUrl(
        "postgresql://vibress:vibress@127.0.0.1:55212/prod_db",
        { fixtureId },
      ),
    ).toThrow(/production-named/);
    expect(() =>
      validateDisposableDatabaseUrl(
        "postgresql://vibress:vibress@127.0.0.1:55432/vibress",
        { fixtureId },
      ),
    ).toThrow(/fixture database/);
    expect(
      validateDisposableDatabaseUrl(
        `postgresql://vibress:vibress@127.0.0.1:55432/vibress_perf_${fixtureId}`,
        { fixtureId },
      ).port,
    ).toBe("55432");
    expect(() =>
      validateDisposableDatabaseUrl(
        `postgresql://vibress:vibress@127.0.0.1:55432/vibress_perf_${fixtureId}?host=prod.example.com`,
        { fixtureId },
      ),
    ).toThrow(/query parameters/);
    expect(() =>
      validateDisposableDatabaseUrl(
        `postgresql://vibress:vibress@127.0.0.1:55432/vibress_perf_${fixtureId}`,
        { fixtureId, expectedPort: "55433" },
      ),
    ).toThrow(/verified disposable PostgreSQL port/);
    expect(() => perfProfiles.validateReadinessPort("5432", "PG port")).toThrow(
      /non-default TCP port/,
    );
  });

  it("exposes pure disposable Redis, fixture identity, and owned-container validators", () => {
    expect(perfProfiles.validateDisposableRedisUrl).toBeTypeOf("function");
    expect(perfProfiles.validatePerfFixtureIdentity).toBeTypeOf("function");
    expect(perfProfiles.validateOwnedComposeTargets).toBeTypeOf("function");
    expect(perfProfiles.withTimeout).toBeTypeOf("function");
    expect(perfProfiles.validateDockerRuntimeIdentity).toBeTypeOf("function");
    expect(perfProfiles.resolveDockerRuntime).toBeTypeOf("function");
    expect(perfProfiles.parseDockerSocketOwners).toBeTypeOf("function");
    expect(perfProfiles.cleanupOwnedQueueJobs).toBeTypeOf("function");
    expect(perfProfiles.drainOwnedQueueJobs).toBeTypeOf("function");
    expect(perfProfiles.validateDatasetFloor).toBeTypeOf("function");
    expect(perfProfiles.validateReadinessPort).toBeTypeOf("function");
    expect(perfProfiles.buildExpectedPerfComposeTopology).toBeTypeOf(
      "function",
    );
  });

  it("builds the exact runtime Compose topology from the fixture identity and ports", () => {
    const readinessDir = "/private/readiness/a1b2c3d4e5f6";
    const expectedServices = perfProfiles.buildExpectedPerfComposeTopology({
      fixtureId,
      composeProject,
      tlsPort: "55210",
      postgresPort: "55432",
      redisPort: "56379",
      readinessDir,
    });

    expect(
      expectedServices.map(({ service, replicas, networks }) => ({
        service,
        replicas,
        networks,
      })),
    ).toEqual([
      {
        service: "api",
        replicas: 2,
        networks: [`${composeProject}_frontend`, `${composeProject}_backend`],
      },
      {
        service: "worker",
        replicas: 2,
        networks: [`${composeProject}_frontend`, `${composeProject}_backend`],
      },
      {
        service: "web",
        replicas: 1,
        networks: [`${composeProject}_frontend`],
      },
      {
        service: "admin",
        replicas: 1,
        networks: [`${composeProject}_frontend`],
      },
      {
        service: "portal",
        replicas: 1,
        networks: [`${composeProject}_frontend`],
      },
      {
        service: "gateway",
        replicas: 1,
        networks: [
          `${composeProject}_frontend`,
          `${composeProject}_readiness_ingress`,
        ],
      },
      {
        service: "postgres",
        replicas: 1,
        networks: [`${composeProject}_backend`],
      },
      {
        service: "redis",
        replicas: 1,
        networks: [`${composeProject}_backend`],
      },
      {
        service: "s3",
        replicas: 1,
        networks: [`${composeProject}_backend`],
      },
      {
        service: "mailpit",
        replicas: 1,
        networks: [`${composeProject}_backend`],
      },
      {
        service: "crm",
        replicas: 1,
        networks: [`${composeProject}_frontend`, `${composeProject}_backend`],
      },
    ]);
    const byService = Object.fromEntries(
      expectedServices.map((service) => [service.service, service]),
    );
    const contentVolume = `${composeProject}_vibress_content`;
    const volume = (name, destination) => ({
      type: "volume",
      name: `${composeProject}_${name}`,
      destination,
      readOnly: false,
    });
    const contentMounts = [
      volume("vibress_content", "/repo/content"),
      volume("vibress_content", "/repo/apps/api/content"),
    ];
    expect(byService.api.mounts).toEqual(contentMounts);
    expect(byService.worker.mounts).toEqual(contentMounts);
    expect(byService.web.mounts).toEqual(contentMounts);
    expect(byService.postgres.mounts).toEqual([
      volume("postgres_data", "/var/lib/postgresql/data"),
      volume("postgres_wal", "/var/lib/postgresql/wal_archive"),
    ]);
    expect(byService.redis.mounts).toEqual([volume("redis_data", "/data")]);
    expect(byService.s3.mounts).toEqual([volume("s3_data", "/data")]);
    expect(byService.gateway.mounts).toEqual([
      {
        type: "bind",
        source: fileURLToPath(
          new URL(
            "../platform/readiness/gateway.conf.template",
            import.meta.url,
          ),
        ),
        destination: "/etc/nginx/templates/default.conf.template",
        readOnly: true,
      },
      {
        type: "bind",
        source: `${readinessDir}/tls`,
        destination: "/etc/nginx/readiness-tls",
        readOnly: true,
      },
    ]);
    expect(byService.crm.mounts).toEqual([]);
    expect(byService.admin.mounts).toEqual([]);
    expect(byService.portal.mounts).toEqual([]);
    expect(byService.mailpit.mounts).toEqual([]);
    expect(byService.crm.publishedPorts).toEqual([]);
    expect(
      Object.fromEntries(
        expectedServices.map(({ service, publishedPorts }) => [
          service,
          publishedPorts,
        ]),
      ),
    ).toEqual({
      api: [],
      worker: [],
      web: [],
      admin: [],
      portal: [],
      gateway: [
        {
          containerPort: "8443/tcp",
          hostIp: "127.0.0.1",
          hostPort: "55210",
        },
      ],
      postgres: [
        {
          containerPort: "5432/tcp",
          hostIp: "127.0.0.1",
          hostPort: "55432",
        },
      ],
      redis: [
        {
          containerPort: "6379/tcp",
          hostIp: "127.0.0.1",
          hostPort: "56379",
        },
      ],
      s3: [],
      mailpit: [],
      crm: [],
    });
    expect(byService.api.mounts[0].name).toBe(contentVolume);
    expect(expectedServices.map(({ service }) => service)).not.toContain(
      "migrate",
    );
    expect(expectedServices.map(({ service }) => service)).not.toContain(
      "crm-setup",
    );
    expect(() =>
      perfProfiles.buildExpectedPerfComposeTopology({
        fixtureId,
        composeProject,
        tlsPort: "55210",
        postgresPort: "55210",
        redisPort: "56379",
        readinessDir,
      }),
    ).toThrow(/ports must be unique/);
    expect(() =>
      perfProfiles.buildExpectedPerfComposeTopology({
        fixtureId,
        composeProject,
        tlsPort: "55210",
        postgresPort: "55432",
        redisPort: "56379",
        readinessDir: "relative/readiness",
      }),
    ).toThrow(/absolute/);
  });

  it("rejects inspected topology mismatches against the generated Compose identity", () => {
    const expectedServices = perfProfiles.buildExpectedPerfComposeTopology({
      fixtureId,
      composeProject,
      tlsPort: "55210",
      postgresPort: "55432",
      redisPort: "56379",
      readinessDir: "/private/readiness/a1b2c3d4e5f6",
    });
    const containers = inspectedContainersFromTopology(expectedServices);
    const targets = [
      {
        service: "gateway",
        host: "127.0.0.1",
        port: "55210",
        containerPort: 8443,
      },
      {
        service: "postgres",
        host: "127.0.0.1",
        port: "55432",
        containerPort: 5432,
      },
      {
        service: "redis",
        host: "127.0.0.1",
        port: "56379",
        containerPort: 6379,
      },
    ];
    const validate = (inspected) =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: inspected,
        targets,
        expectedServices,
        requiredServices: ["api", "worker", "web", "crm"],
      });

    expect(() => validate(containers)).not.toThrow();

    const crmWithMount = structuredClone(containers);
    crmWithMount
      .find(
        (container) =>
          container.Config.Labels["com.docker.compose.service"] === "crm",
      )
      .Mounts.push({
        Type: "volume",
        Name: `${composeProject}_unexpected_data`,
        Destination: "/data",
        RW: true,
      });
    expect(() => validate(crmWithMount)).toThrow(/mount identity mismatch/);

    const gatewayWithPublicPort = structuredClone(containers);
    gatewayWithPublicPort.find(
      (container) =>
        container.Config.Labels["com.docker.compose.service"] === "gateway",
    ).NetworkSettings.Ports["8443/tcp"][0].HostIp = "0.0.0.0";
    expect(() => validate(gatewayWithPublicPort)).toThrow(
      /non-loopback binding/,
    );

    const crmWithIngress = structuredClone(containers);
    crmWithIngress.find(
      (container) =>
        container.Config.Labels["com.docker.compose.service"] === "crm",
    ).NetworkSettings.Networks[`${composeProject}_readiness_ingress`] = {};
    expect(() => validate(crmWithIngress)).toThrow(/network identity mismatch/);

    expect(() => validate(containers.slice(0, -1))).toThrow(/replica for crm/);
  });

  it("accepts only a verified local Docker engine and rejects ambiguous selection", async () => {
    const homeDir = "/Users/readiness";
    const socketPath = `${homeDir}/.docker/run/docker.sock`;
    const localIdentity = {
      contextName: "desktop-linux",
      endpoint: `unix://${socketPath}`,
      socketOwner: {
        pid: 123,
        uid: 501,
        command: "com.docker.backend",
        executable:
          "/Applications/Docker.app/Contents/MacOS/com.docker.backend",
        socketPath,
        codeSignatureValid: true,
        teamIdentifier: "9BNSXJN65R",
      },
      expectedEngineId: "approved-engine-id",
      actualEngineId: "approved-engine-id",
      platform: "darwin",
      homeDir,
      uid: 501,
    };
    expect(
      perfProfiles.validateDockerRuntimeIdentity(localIdentity).engineId,
    ).toBe("approved-engine-id");

    for (const key of [
      "DOCKER_HOST",
      "DOCKER_CONTEXT",
      "DOCKER_TLS_VERIFY",
      "DOCKER_CERT_PATH",
      "DOCKER_API_VERSION",
      "DOCKER_CONFIG",
    ]) {
      const calls = [];
      await expect(
        perfProfiles.resolveDockerRuntime({
          env: { [key]: "ambiguous" },
          approvedEngineId: "approved-engine-id",
          execFileAsync: async (...args) => calls.push(args),
          ownerResolver: async () => {
            throw new Error("must not inspect an unresolved endpoint");
          },
        }),
      ).rejects.toThrow(/Docker environment override/);
      expect(calls).toEqual([]);
    }

    for (const endpoint of [
      "ssh://builder.example",
      "tcp://127.0.0.1:2375",
      "unix:///tmp/forwarded-docker.sock",
    ]) {
      expect(() =>
        perfProfiles.validateDockerRuntimeIdentity({
          ...localIdentity,
          endpoint,
        }),
      ).toThrow(/local Docker socket/);
    }
    expect(() =>
      perfProfiles.validateDockerRuntimeIdentity({
        ...localIdentity,
        expectedEngineId: "",
      }),
    ).toThrow(/approved Docker Engine ID/);
    expect(() =>
      perfProfiles.validateDockerRuntimeIdentity({
        ...localIdentity,
        actualEngineId: "different-engine-id",
      }),
    ).toThrow(/Engine ID mismatch/);
    expect(() =>
      perfProfiles.validateDockerRuntimeIdentity({
        ...localIdentity,
        socketOwner: {
          ...localIdentity.socketOwner,
          command: "ssh",
        },
      }),
    ).toThrow(/socket owner/);
    expect(() =>
      perfProfiles.validateDockerRuntimeIdentity({
        ...localIdentity,
        socketOwner: {
          ...localIdentity.socketOwner,
          executable: "/tmp/com.docker.backend",
        },
      }),
    ).toThrow(/socket owner/);
    expect(
      perfProfiles.parseDockerSocketOwners(
        `p123\nccom.docker.backend\nu501\nn${socketPath}\np234\ncssh\nu501\nn->0x1234`,
        socketPath,
      ),
    ).toEqual([
      {
        pid: 123,
        command: "com.docker.backend",
        uid: 501,
        socketPath,
      },
    ]);
  });

  it("pins Docker commands to the resolved context and checks its Engine ID before use", async () => {
    const contextName = "desktop-linux";
    const socketPath = "/Users/readiness/.docker/run/docker.sock";
    const calls = [];
    const sequence = [];
    const dockerEnvironments = [];
    let contextEndpoint = `unix://${socketPath}`;
    let actualEngineId = "approved-engine-id";
    let ownerInspections = 0;
    const runtime = await perfProfiles.resolveDockerRuntime({
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/readiness",
        DATABASE_URL: "postgresql://not-forwarded",
        READINESS_CRM_TOKEN: "not-forwarded",
        READINESS_ADMIN_PASSWORD: "not-forwarded",
      },
      platform: "darwin",
      homeDir: "/Users/readiness",
      uid: 501,
      approvedEngineId: "approved-engine-id",
      dockerBinary: "/test/docker",
      dockerCliResolver: async () => "/test/docker",
      ownerResolver: async (path) => {
        sequence.push("socket owner");
        ownerInspections += 1;
        return {
          pid: 123,
          uid: 501,
          command: "com.docker.backend",
          executable:
            "/Applications/Docker.app/Contents/MacOS/com.docker.backend",
          socketPath: path,
          codeSignatureValid: true,
          teamIdentifier: "9BNSXJN65R",
        };
      },
      execFileAsync: async (_file, args, options) => {
        calls.push(args);
        dockerEnvironments.push(options.env);
        if (args[0] === "context" && args[1] === "show") {
          sequence.push("context show");
          return { stdout: `${contextName}\n` };
        }
        if (args[0] === "context" && args[1] === "inspect") {
          sequence.push("context inspect");
          return {
            stdout: JSON.stringify([
              {
                Name: contextName,
                Endpoints: {
                  docker: { Host: contextEndpoint },
                },
              },
            ]),
          };
        }
        if (args[0] === "--host" && args[2] === "info") {
          sequence.push("daemon info");
          return { stdout: `${actualEngineId}\n` };
        }
        if (args[0] === "--host" && args[2] === "ps") {
          return { stdout: "fixture-container\n" };
        }
        throw new Error(`Unexpected Docker command: ${args.join(" ")}`);
      },
    });
    await runtime.runDocker(["ps", "--quiet"]);
    expect(calls.at(-1)).toEqual([
      "--host",
      `unix://${socketPath}`,
      "ps",
      "--quiet",
    ]);
    expect(calls.some((args) => args.includes("info"))).toBe(true);
    expect(sequence).toEqual([
      "context show",
      "context inspect",
      "context show",
      "context inspect",
      "socket owner",
      "daemon info",
      "context show",
      "context inspect",
      "socket owner",
      "daemon info",
    ]);
    expect(ownerInspections).toBe(2);
    expect(
      dockerEnvironments.every(
        (env) =>
          !Object.hasOwn(env, "DATABASE_URL") &&
          !Object.hasOwn(env, "READINESS_CRM_TOKEN") &&
          !Object.hasOwn(env, "READINESS_ADMIN_PASSWORD"),
      ),
    ).toBe(true);
    expect(
      calls
        .filter((args) => args[0] === "--host")
        .every((args) => args[1] === `unix://${socketPath}`),
    ).toBe(true);
    const verifiedCommandCount = calls.length;
    contextEndpoint = "tcp://attacker.example:2375";
    await expect(runtime.runDocker(["ps"])).rejects.toThrow(
      /context|endpoint/i,
    );
    expect(
      calls
        .slice(verifiedCommandCount)
        .some((args) => args[0] === "--host" && args.includes("ps")),
    ).toBe(false);
    contextEndpoint = `unix://${socketPath}`;
    actualEngineId = "redirected-engine-id";
    await expect(runtime.runDocker(["ps"])).rejects.toThrow(
      /Engine ID mismatch/,
    );
    expect(calls.at(-1)).toEqual([
      "--host",
      `unix://${socketPath}`,
      "info",
      "--format",
      "{{.ID}}",
    ]);
    expect(ownerInspections).toBe(3);
  });

  it.each([
    [
      "active context",
      () => ({ contextName: "foreign-context" }),
      /context.*drift/i,
    ],
    [
      "Docker CLI",
      () => ({ dockerBinary: "/replacement/docker" }),
      /CLI.*identity/i,
    ],
  ])(
    "refuses to run a Docker command after %s identity drift",
    async (_identity, drift, message) => {
      let contextName = "desktop-linux";
      let cliPath = "/test/docker";
      const calls = [];
      const dockerCliResolver = async () => cliPath;
      const socketPath = "/Users/readiness/.docker/run/docker.sock";
      const runtime = await perfProfiles.resolveDockerRuntime({
        env: { PATH: "/usr/bin:/bin", HOME: "/Users/readiness" },
        platform: "darwin",
        homeDir: "/Users/readiness",
        uid: 501,
        approvedEngineId: "approved-engine-id",
        dockerBinary: cliPath,
        dockerCliResolver,
        ownerResolver: async (path) => ({
          pid: 123,
          uid: 501,
          command: "com.docker.backend",
          executable:
            "/Applications/Docker.app/Contents/MacOS/com.docker.backend",
          socketPath: path,
          codeSignatureValid: true,
          teamIdentifier: "9BNSXJN65R",
        }),
        execFileAsync: async (_file, args) => {
          calls.push(args);
          if (args[0] === "context" && args[1] === "show") {
            return { stdout: `${contextName}\n` };
          }
          if (args[0] === "context" && args[1] === "inspect") {
            return {
              stdout: JSON.stringify([
                {
                  Name: contextName,
                  Endpoints: {
                    docker: { Host: `unix://${socketPath}` },
                  },
                },
              ]),
            };
          }
          if (args[0] === "--host" && args[2] === "info") {
            return { stdout: "approved-engine-id\n" };
          }
          return { stdout: "" };
        },
      });
      const expected = drift();
      contextName = expected.contextName ?? contextName;
      cliPath = expected.dockerBinary ?? cliPath;

      await expect(runtime.runDocker(["ps", "--quiet"])).rejects.toThrow(
        message,
      );
      expect(calls.some((args) => args.at(-2) === "ps")).toBe(false);
    },
  );

  it("rejects missing or remote Docker identity before querying the daemon", async () => {
    const calls = [];
    await expect(
      perfProfiles.resolveDockerRuntime({
        env: {},
        execFileAsync: async (...args) => {
          calls.push(args);
          return { stdout: "" };
        },
        ownerResolver: async () => ({}),
      }),
    ).rejects.toThrow(/READINESS_APPROVED_DOCKER_ENGINE_ID/);
    expect(calls).toEqual([]);
    const execFileAsync = async (_file, args) => {
      calls.push(args);
      if (args[0] === "context" && args[1] === "show") {
        return { stdout: "remote\n" };
      }
      if (args[0] === "context" && args[1] === "inspect") {
        return {
          stdout: JSON.stringify([
            {
              Name: "remote",
              Endpoints: { docker: { Host: "ssh://builder.example" } },
            },
          ]),
        };
      }
      throw new Error(`Unexpected Docker command: ${args.join(" ")}`);
    };
    await expect(
      perfProfiles.resolveDockerRuntime({
        env: {},
        approvedEngineId: "approved-engine-id",
        dockerBinary: "/test/docker",
        dockerCliResolver: async () => "/test/docker",
        execFileAsync,
        ownerResolver: async () => {
          throw new Error("remote endpoint must not inspect a socket");
        },
      }),
    ).rejects.toThrow(/local Docker socket/);
    expect(calls.some((args) => args.includes("info"))).toBe(false);
  });

  it("requires one local Docker socket owner executable", async () => {
    const socketPath = "/Users/readiness/.docker/run/docker.sock";
    const calls = [];
    const owner = await inspectDockerSocketOwner(socketPath, {
      platform: "darwin",
      homeDir: "/Users/readiness",
      exec: async (file, args, options) => {
        calls.push({ file, args, options });
        if (args[0] === "-nP") {
          return {
            stdout: `p123\nccom.docker.backend\nu501\nn${socketPath}\n`,
          };
        }
        if (args[0] === "-a") {
          return {
            stdout:
              "p123\nftxt\nn/Applications/Docker.app/Contents/MacOS/com.docker.backend\n",
          };
        }
        if (args[0] === "--verify") return { stdout: "" };
        if (args[0] === "--display") {
          return { stdout: "TeamIdentifier=9BNSXJN65R\n", stderr: "" };
        }
        throw new Error(`Unexpected owner inspection: ${args.join(" ")}`);
      },
      statPath: async (path) =>
        path === socketPath
          ? { isSocket: () => true }
          : { isFile: () => true, uid: 0, mode: 0o755 },
    });
    expect(owner).toMatchObject({
      pid: 123,
      uid: 501,
      command: "com.docker.backend",
      socketPath,
      codeSignatureValid: true,
    });
    expect(calls).toHaveLength(4);
    expect(calls.map(({ file }) => file)).toEqual([
      "/usr/sbin/lsof",
      "/usr/sbin/lsof",
      "/usr/bin/codesign",
      "/usr/bin/codesign",
    ]);

    await expect(
      inspectDockerSocketOwner(socketPath, {
        platform: "darwin",
        exec: async () => ({
          stdout:
            `p123\nccom.docker.backend\nu501\nn${socketPath}\n` +
            `p234\ncssh\nu501\nn${socketPath}\n`,
        }),
        statPath: async () => ({ isSocket: () => true }),
      }),
    ).rejects.toThrow(/missing or ambiguous/);
  });

  it("resolves only an approved Docker CLI binary and rejects PATH wrappers", async () => {
    expect(resolveDockerCli).toBeTypeOf("function");
    const originalPath = process.env.PATH;
    process.env.PATH = "/nonexistent/readiness-path";
    try {
      await expect(
        Promise.resolve().then(() => resolveDockerCli()),
      ).rejects.toThrow(/Docker CLI executable was not found/);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
    const signatureCalls = [];
    await expect(
      resolveDockerCli({
        pathValue: "/usr/local/bin",
        platform: "darwin",
        uid: 501,
        homeDir: "/Users/readiness",
        realpathPath: async () =>
          "/Applications/Docker.app/Contents/Resources/bin/docker",
        statPath: async () => ({
          isFile: () => true,
          uid: 0,
          mode: 0o100755,
        }),
        exec: async (file, args) => {
          signatureCalls.push({ file, args });
          return {
            stdout: "TeamIdentifier=9BNSXJN65R\n",
            stderr: "",
          };
        },
      }),
    ).resolves.toBe("/Applications/Docker.app/Contents/Resources/bin/docker");
    expect(signatureCalls).toHaveLength(2);
    await expect(
      resolveDockerCli({
        pathValue: "/tmp/wrappers:/usr/local/bin",
        platform: "darwin",
        uid: 501,
        homeDir: "/Users/readiness",
        realpathPath: async (candidate) => candidate,
        statPath: async () => ({
          isFile: () => true,
          uid: 501,
          mode: 0o100755,
        }),
      }),
    ).rejects.toThrow(/unapproved Docker CLI executable/);
    await expect(
      resolveDockerCli({
        pathValue: "/usr/local/bin",
        platform: "darwin",
        uid: 501,
        homeDir: "/Users/readiness",
        realpathPath: async () =>
          "/Applications/Docker.app/Contents/Resources/bin/docker",
        statPath: async () => ({
          isFile: () => true,
          uid: 0,
          mode: 0o100755,
        }),
        exec: async () => ({
          stdout: "TeamIdentifier=OTHERTEAM\n",
          stderr: "",
        }),
      }),
    ).rejects.toThrow(/not signed by Docker Inc/);
  });

  it("cleans only run-owned queue jobs and fails closed on active or incomplete cleanup", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());

    async function cleanup(options) {
      const result = perfProfiles.cleanupOwnedQueueJobs(options);
      await vi.advanceTimersByTimeAsync(options.timeoutMs);
      return result;
    }

    function makeQueue(initialJobs, removeJob) {
      const jobs = new Map(
        [...initialJobs].map(([id, state]) => [
          id,
          {
            id,
            state,
            getState: async function getState() {
              return this.state;
            },
            remove: async function remove() {
              await removeJob(this);
            },
          },
        ]),
      );
      removeJob ??= (job) => jobs.delete(job.id);
      return {
        jobs,
        getJob: async (id) => jobs.get(id) ?? null,
      };
    }

    const completeQueue = makeQueue(
      new Map([
        ["owned-1", "completed"],
        ["owned-2", "failed"],
        ["unrelated", "waiting"],
      ]),
    );
    const complete = await cleanup({
      queue: completeQueue,
      jobIds: ["owned-1", "owned-2"],
      timeoutMs: 30,
      pollIntervalMs: 1,
    });
    expect(complete.status).toBe("PASS");
    expect(completeQueue.jobs.has("unrelated")).toBe(true);
    expect(completeQueue.jobs.has("owned-1")).toBe(false);
    expect(completeQueue.jobs.has("owned-2")).toBe(false);

    const activeQueue = makeQueue(new Map([["active-job", "active"]]));
    // The next lookup times out after the first poll confirms activity.
    activeQueue.getJob = vi
      .fn(() => new Promise(() => {}))
      .mockImplementationOnce(activeQueue.getJob);
    const active = await cleanup({
      queue: activeQueue,
      jobIds: ["active-job"],
      timeoutMs: 10,
      pollIntervalMs: 1,
    });
    expect(active.status).toBe("FAIL");
    expect(active.activeJobIds).toEqual(["active-job"]);
    expect(active.teardownRequired).toBe(true);
    expect(activeQueue.getJob).toHaveBeenCalledTimes(2);
    expect(activeQueue.jobs.has("active-job")).toBe(true);

    const finishingQueue = makeQueue(new Map([["finishing", "completed"]]));
    finishingQueue.jobs.get("finishing").getState = vi
      .fn(async () => "completed")
      .mockResolvedValueOnce("active");
    const finished = await cleanup({
      queue: finishingQueue,
      jobIds: ["finishing"],
      timeoutMs: 10,
      pollIntervalMs: 1,
    });
    expect(finished.status).toBe("PASS");
    expect(finished.activeJobIds).toEqual([]);

    const racedQueue = makeQueue(
      new Map([["raced-job", "completed"]]),
      async (job) => {
        job.state = "active";
        throw new Error("job has an active lock");
      },
    );
    const raced = await cleanup({
      queue: racedQueue,
      jobIds: ["raced-job"],
      timeoutMs: 10,
      pollIntervalMs: 1,
    });
    expect(raced.status).toBe("FAIL");
    expect(raced.errors.join(" ")).toMatch(/active lock/);

    const stuckQueue = makeQueue(
      new Map([["stuck-job", "waiting"]]),
      async () => {
        throw new Error("Redis remove failed");
      },
    );
    const stuck = await cleanup({
      queue: stuckQueue,
      jobIds: ["stuck-job"],
      timeoutMs: 10,
      pollIntervalMs: 1,
    });
    expect(stuck.status).toBe("FAIL");
    expect(stuck.unresolvedJobIds).toEqual(["stuck-job"]);
    expect(stuck.teardownRequired).toBe(true);
    expect(stuck.errors.join(" ")).toMatch(/Redis remove failed/);
  });

  it("times out a bounded queue drain without deleting active jobs", async () => {
    expect(perfProfiles.drainOwnedQueueJobs).toBeTypeOf("function");
    let removeCalls = 0;
    const result = await perfProfiles.drainOwnedQueueJobs({
      queue: {
        getJob: async () => ({
          getState: async () => "active",
          remove: async () => {
            removeCalls += 1;
          },
        }),
      },
      jobIds: ["owned-active"],
      timeoutMs: 10,
      pollIntervalMs: 1,
    });
    expect(result.timedOut).toBe(true);
    expect(result.counts.active).toBe(1);
    expect(removeCalls).toBe(0);
  });

  it("returns a timeout when a queue lookup outlives the drain deadline", async () => {
    const result = await perfProfiles.drainOwnedQueueJobs({
      queue: {
        getJob: () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  getState: async () => "active",
                }),
              30,
            ),
          ),
      },
      jobIds: ["slow-owned-job"],
      timeoutMs: 5,
      pollIntervalMs: 1,
    });

    expect(result.timedOut).toBe(true);
    expect(result.counts.active).toBe(1);
  });

  it("rejects missing dataset telemetry and datasets below the selected profile floor", () => {
    expect(() =>
      perfProfiles.validateDatasetFloor(
        { posts: 799 },
        WORKLOAD_PROFILES.standard,
      ),
    ).toThrow(/below 800/);
    expect(() =>
      perfProfiles.validateDatasetFloor(
        { posts: Number.NaN },
        WORKLOAD_PROFILES.standard,
      ),
    ).toThrow(/Invalid dataset telemetry/);
    expect(
      perfProfiles.validateDatasetFloor(
        { posts: 800 },
        WORKLOAD_PROFILES.standard,
      ),
    ).toBe(true);
    expect(evaluateMemoryDrift([], 256, ["api-1"]).status).toBe("FAIL");
  });

  it.skipIf(!dockerIntegrationEnabled)(
    "verifies an actual owner-approved Docker engine and disposable fixture",
    async () => {
      const fixtureId = process.env.READINESS_PERF_FIXTURE_ID?.trim() ?? "";
      const composeProject =
        process.env.READINESS_COMPOSE_PROJECT?.trim() ?? "";
      const gateway = validateLoopbackUrl(
        process.env.READINESS_ORIGIN?.trim() ?? "",
      );
      const dockerBinary = await resolveDockerCli();
      const runtime = await perfProfiles.resolveDockerRuntime({
        env: process.env,
        dockerBinary,
        dockerCliResolver: resolveDockerCli,
        execFileAsync: promisify(execFile),
        ownerResolver: inspectDockerSocketOwner,
      });
      const targets = [
        {
          service: "gateway",
          host: gateway.hostname,
          port: gateway.port,
          containerPort: 8443,
        },
        {
          service: "postgres",
          host: "127.0.0.1",
          port: process.env.READINESS_PG_PORT,
          containerPort: 5432,
        },
        {
          service: "redis",
          host: "127.0.0.1",
          port: process.env.READINESS_REDIS_PORT,
          containerPort: 6379,
        },
      ];
      const { stdout: idsOutput } = await runtime.runDocker([
        "ps",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${composeProject}`,
      ]);
      const ids = idsOutput.trim().split(/\s+/).filter(Boolean);
      const { stdout: inspectOutput } = await runtime.runDocker([
        "inspect",
        ...ids,
      ]);
      expect(
        perfProfiles.validateOwnedComposeTargets({
          fixtureId,
          composeProject,
          containers: JSON.parse(inspectOutput),
          targets,
          requiredServices: ["api", "worker", "web", "crm"],
        }),
      ).toBe(true);
    },
  );

  it("requires passworded Redis DB 0 on a literal loopback target", () => {
    expect(() =>
      perfProfiles.validateDisposableRedisUrl("redis://127.0.0.1:56379/0"),
    ).toThrow(/password/);
    expect(() =>
      perfProfiles.validateDisposableRedisUrl(
        "redis://:secret@localhost:56379/0",
      ),
    ).toThrow(/loopback/);
    expect(() =>
      perfProfiles.validateDisposableRedisUrl(
        "redis://:secret@127.0.0.1:56379/1",
      ),
    ).toThrow(/database 0/);
    expect(
      perfProfiles.validateDisposableRedisUrl(
        "redis://:fixture-secret@127.0.0.1:56379/0",
      ).port,
    ).toBe("56379");
    expect(() =>
      perfProfiles.validateDisposableRedisUrl(
        "redis://:fixture-secret@127.0.0.1:56379/0",
        { expectedPort: "56380" },
      ),
    ).toThrow(/verified disposable Redis port/);
  });

  it("accepts only service bindings owned by the identified disposable Compose project", () => {
    const containers = [
      ownedContainer("gateway", 8443, 55210),
      ownedContainer("postgres", 5432, 55432),
      ownedContainer("redis", 6379, 56379),
    ];
    expect(
      perfProfiles.validatePerfFixtureIdentity({ fixtureId, composeProject }),
    ).toEqual({
      fixtureId,
      composeProject,
    });
    expect(() =>
      perfProfiles.validatePerfFixtureIdentity({
        fixtureId,
        composeProject: "vibress-prod",
      }),
    ).toThrow(/must be/);
    expect(() =>
      perfProfiles.validatePerfFixtureIdentity({
        fixtureId: "short",
        composeProject,
      }),
    ).toThrow(/FIXTURE_ID/);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers,
        targets: [
          {
            service: "gateway",
            host: "127.0.0.1",
            port: "55210",
            containerPort: 8443,
          },
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
          {
            service: "redis",
            host: "127.0.0.1",
            port: "56379",
            containerPort: 6379,
          },
        ],
        expectedServices: expectedOwnedServices("gateway", "postgres", "redis"),
      }),
    ).not.toThrow();
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [ownedContainer("postgres", 5432, 55432)],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: "5433",
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/container port/);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [ownedContainer("postgres", 5432, 55432)],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
        requiredServices: ["api", "worker", "web", "crm"],
      }),
    ).toThrow(/missing required service api/);

    const postgresWithoutFixtureVolumes = {
      ...ownedContainer("postgres", 5432, 55432),
      Mounts: [],
    };
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [postgresWithoutFixtureVolumes],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/PostgreSQL fixture volumes|mount identity/);

    const wrongProject = ownedContainer("postgres", 5432, 55432);
    wrongProject.Config.Labels["com.docker.compose.project"] = "vibress-prod";
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [wrongProject],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/owned project/);
    const wrongName = ownedContainer("postgres", 5432, 55432);
    wrongName.Name = "/vibress-prod-postgres-1";
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [wrongName],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/container identity/);
    const wrongNetwork = ownedContainer("postgres", 5432, 55432);
    wrongNetwork.NetworkSettings.Networks = { production_backend: {} };
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [wrongNetwork],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/network identity/);
    const wrongVolume = ownedContainer("postgres", 5432, 55432);
    wrongVolume.Mounts = [
      {
        Type: "volume",
        Name: "production_postgres_data",
        Destination: "/var/lib/postgresql/data",
        RW: true,
      },
    ];
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [
          {
            ...wrongVolume,
            Mounts: [{ Type: "volume", Name: "production_postgres_data" }],
          },
        ],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow("Invalid inspected Compose mount identity");
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [wrongVolume],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/mount identity mismatch/);

    const publicBinding = ownedContainer("postgres", 5432, 55432);
    publicBinding.NetworkSettings.Ports["5432/tcp"][0].HostIp = "0.0.0.0";
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [publicBinding],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/non-loopback binding/);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [ownedContainer("postgres", 5432, 55432)],
        targets: [
          {
            service: "postgres",
            host: "[::1]",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/published port set|not bound/);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [ownedContainer("postgres")],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/published port set|not bound/);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers,
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55433",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
      }),
    ).toThrow(/not bound/);
  });

  it("requires exact Compose container, service, network, and mount identities", () => {
    const postgres = ownedContainer("postgres", 5432, 55432);
    const target = {
      service: "postgres",
      host: "127.0.0.1",
      port: "55432",
      containerPort: 5432,
    };
    const expectedServices = expectedOwnedServices("postgres");
    const validate = (containers, overrides = {}) =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers,
        targets: [target],
        expectedServices,
        ...overrides,
      });

    expect(() => validate([postgres])).not.toThrow();

    const prefixCollision = {
      ...postgres,
      Name: `/${composeProject}-postgres-shadow-1`,
    };
    expect(() => validate([prefixCollision])).toThrow(/container identity/);

    const extraService = ownedContainer("api");
    expect(() => validate([postgres, extraService])).toThrow(
      /unexpected service|service set/i,
    );
    expect(() =>
      validate([postgres, { ...postgres, Id: "postgres-container-2" }]),
    ).toThrow(/replica|container identity/i);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [postgres],
        targets: [target],
        expectedServices: expectedOwnedServices("postgres", "redis"),
      }),
    ).toThrow(
      /Missing or duplicate expected Compose service replica for redis/,
    );

    const unexpectedOwnedNetwork = {
      ...postgres,
      NetworkSettings: {
        ...postgres.NetworkSettings,
        Networks: { [`${composeProject}_backend_shadow`]: {} },
      },
    };
    expect(() => validate([unexpectedOwnedNetwork])).toThrow(
      /network identity/,
    );

    const unexpectedOwnedMount = {
      ...postgres,
      Mounts: [
        ...postgres.Mounts,
        {
          Type: "volume",
          Name: `${composeProject}_unexpected_data`,
          Destination: "/unexpected",
          RW: true,
        },
      ],
    };
    expect(() => validate([unexpectedOwnedMount])).toThrow(/mount identity/);
  });

  it("requires CRM to be named in the complete expected service topology", () => {
    const postgres = ownedContainer("postgres", 5432, 55432);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [postgres],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        requiredServices: ["api", "worker", "web", "crm"],
      }),
    ).toThrow(/Complete expected Compose service topology is required/);
    expect(() =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [postgres],
        targets: [
          {
            service: "postgres",
            host: "127.0.0.1",
            port: "55432",
            containerPort: 5432,
          },
        ],
        expectedServices: expectedOwnedServices("postgres"),
        requiredServices: ["crm"],
      }),
    ).toThrow(/expected.*service topology.*crm|crm.*expected/i);
  });

  it("rejects any extra published port, including public and port-prefix collisions", () => {
    const target = {
      service: "postgres",
      host: "127.0.0.1",
      port: "55432",
      containerPort: 5432,
    };
    const validate = (container) =>
      perfProfiles.validateOwnedComposeTargets({
        fixtureId,
        composeProject,
        containers: [container],
        targets: [target],
        expectedServices: expectedOwnedServices("postgres"),
      });

    const extraPublicPort = ownedContainer("postgres", 5432, 55432);
    extraPublicPort.NetworkSettings.Ports["5433/tcp"] = [
      { HostIp: "0.0.0.0", HostPort: "5433" },
    ];
    expect(() => validate(extraPublicPort)).toThrow(
      /published port set|non-loopback binding/,
    );

    const extraLoopbackPort = ownedContainer("postgres", 5432, 55432);
    extraLoopbackPort.NetworkSettings.Ports["15432/tcp"] = [
      { HostIp: "127.0.0.1", HostPort: "15432" },
    ];
    expect(() => validate(extraLoopbackPort)).toThrow(/published port set/);

    const prefixedContainerPort = ownedContainer("postgres", 5432, 55432);
    prefixedContainerPort.NetworkSettings.Ports["5432/tcp-extra"] = [
      { HostIp: "127.0.0.1", HostPort: "15433" },
    ];
    expect(() => validate(prefixedContainerPort)).toThrow(/published port set/);
  });

  it("collects real host hardware profile with explicit capacity disclaimer", () => {
    const profile = collectHardwareProfile({
      topology: "disposable-compose-2x-api-2x-worker",
      pgVersion: 160016,
      dataset: { posts: 800 },
    });
    expect(profile.cpuCores).toBeGreaterThan(0);
    expect(profile.totalMemoryMb).toBeGreaterThan(0);
    expect(profile.pgVersion).toBe(160016);
    expect(profile.scopeDisclaimer).toMatch(/never extrapolate/i);
    expect(WORKLOAD_PROFILES.standard.saturationConnections).toEqual([
      10, 50, 100,
    ]);
  });

  it("separates rate-limit 429 from 5xx errors and enforces p95/p99 budgets", () => {
    const latencies = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(calculatePercentile(latencies, 0.95)).toBe(95);
    const incompleteCounters = summarizeAutocannonResult({
      name: "missing-counters",
      phase: "load",
      connections: 10,
      durationSeconds: 5,
      latenciesMs: Array.from({ length: 100 }, (_, i) => i + 1),
      budget: DEFAULT_SLO_BUDGETS.contentPostsList,
      result: {
        duration: 5,
        "2xx": 100,
        requests: { total: 100, average: 20 },
        throughput: { average: 10000 },
        statusCodeStats: { 200: { count: 100 } },
        latency: { max: 100 },
      },
    });
    expect(incompleteCounters.status).toBe("FAIL");
    expect(incompleteCounters.failures.join(" ")).toMatch(
      /invalid .* telemetry/,
    );

    const searchPass = summarizeAutocannonResult({
      name: "search",
      phase: "saturation-c50",
      connections: 50,
      durationSeconds: 5,
      latenciesMs: Array.from({ length: 100 }, (_, i) => i + 1),
      budget: DEFAULT_SLO_BUDGETS.searchRateLimited,
      result: {
        duration: 5,
        "1xx": 0,
        "2xx": 200,
        "3xx": 0,
        "4xx": 300,
        "5xx": 0,
        errors: 0,
        timeouts: 0,
        resets: 0,
        requests: { total: 500, sent: 500, average: 100 },
        throughput: { average: 50000 },
        statusCodeStats: { 200: { count: 200 }, 429: { count: 300 } },
        latency: { p50: 15, p90: 25, p97_5: 30, p99: 35, max: 100 },
      },
    });
    expect(searchPass.status).toBe("PASS");
    expect(searchPass.count429).toBe(300);
    expect(searchPass.other4xx).toBe(0);

    const serverErrorFail = summarizeAutocannonResult({
      name: "content-posts",
      phase: "load",
      connections: 10,
      durationSeconds: 5,
      latenciesMs: [5, 10, 15],
      budget: DEFAULT_SLO_BUDGETS.contentPostsList,
      result: {
        duration: 5,
        "1xx": 0,
        "2xx": 99,
        "3xx": 0,
        "4xx": 0,
        "5xx": 1,
        errors: 0,
        timeouts: 0,
        resets: 0,
        requests: { total: 100, sent: 100, average: 20 },
        throughput: { average: 10000 },
        statusCodeStats: { 200: { count: 99 }, 500: { count: 1 } },
        latency: { p50: 10, p90: 15, p97_5: 20, p99: 25, max: 30 },
      },
    });
    expect(serverErrorFail.status).toBe("FAIL");
    expect(serverErrorFail.failures.join(" ")).toMatch(/5xx error rate/);

    const noSamples = summarizeAutocannonResult({
      name: "empty-latency-samples",
      phase: "load",
      connections: 10,
      durationSeconds: 5,
      latenciesMs: [],
      budget: DEFAULT_SLO_BUDGETS.contentPostsList,
      result: {
        duration: 5,
        "1xx": 0,
        "2xx": 100,
        "3xx": 0,
        "4xx": 0,
        "5xx": 0,
        errors: 0,
        timeouts: 0,
        resets: 0,
        requests: { total: 100, sent: 100, average: 20 },
        throughput: { average: 10000 },
        statusCodeStats: { 200: { count: 100 } },
        latency: { p50: 0, p90: 0, p97_5: 0, p99: 0, max: 0 },
      },
    });
    expect(noSamples.status).toBe("FAIL");
    expect(noSamples.p95Ms).toBeNull();
    expect(noSamples.failures.join(" ")).toMatch(/latency samples/);
    expect(
      summarizeAutocannonResult({
        name: "malformed-result",
        phase: "load",
        connections: 10,
        durationSeconds: 5,
        result: null,
        latenciesMs: [],
        budget: DEFAULT_SLO_BUDGETS.contentPostsList,
      }).status,
    ).toBe("FAIL");

    const belowFloor = summarizeAutocannonResult({
      name: "below-latency-floor",
      phase: "load",
      connections: 10,
      durationSeconds: 5,
      latenciesMs: Array.from({ length: 49 }, () => 10),
      budget: DEFAULT_SLO_BUDGETS.contentPostsList,
      result: {
        duration: 5,
        "1xx": 0,
        "2xx": 100,
        "3xx": 0,
        "4xx": 0,
        "5xx": 0,
        errors: 0,
        timeouts: 0,
        resets: 0,
        requests: { total: 100, sent: 100, average: 20 },
        throughput: { average: 10000 },
        statusCodeStats: { 200: { count: 100 } },
        latency: { p50: 10, p90: 10, p97_5: 10, p99: 10, max: 10 },
      },
    });
    expect(belowFloor.status).toBe("FAIL");
    expect(belowFloor.failures.join(" ")).toMatch(
      /latency samples 49 below 50/,
    );
  });

  it("allows only owned internal bridge networks and owned local volumes", () => {
    const networks = ["frontend", "backend", "readiness_ingress"].map(
      (name) => ({
        Id: `${name}-network-id`,
        Name: `${composeProject}_${name}`,
        Driver: "bridge",
        Scope: "local",
        Internal: true,
        Options: {},
        Containers: {},
        Labels: {
          "com.docker.compose.project": composeProject,
          "com.docker.compose.network": name,
        },
      }),
    );
    const volumes = [
      "postgres_data",
      "postgres_wal",
      "redis_data",
      "vibress_content",
      "s3_data",
    ].map((name) => ({
      Name: `${composeProject}_${name}`,
      Mountpoint: `/var/lib/docker/volumes/${composeProject}_${name}/_data`,
      Driver: "local",
      Options: null,
      Labels: {
        "com.docker.compose.project": composeProject,
        "com.docker.compose.volume": name,
      },
    }));
    const inventory = {
      fixtureId,
      composeProject,
      containers: [],
      networks,
      volumes,
      readinessDir: "/private/fixture",
      tlsPort: "15443",
      postgresPort: "15432",
      redisPort: "16379",
    };
    const networkMissingId = { ...networks[0] };
    delete networkMissingId.Id;

    expect(perfProfiles.validateOwnedPerfResourceInventory(inventory)).toBe(
      true,
    );
    for (const invalidNetwork of [
      { ...networks[0], Id: "" },
      networkMissingId,
      {
        ...networks[0],
        Labels: {
          ...networks[0].Labels,
          "com.docker.compose.project": "foreign",
        },
      },
      { ...networks[0], Name: `${composeProject}_unexpected` },
      { ...networks[0], Internal: false },
      { ...networks[0], Driver: "overlay" },
      { ...networks[0], Scope: "swarm" },
      {
        ...networks[0],
        Options: { "com.docker.network.bridge.name": "docker0" },
      },
      ((network) => {
        delete network.Containers;
        return network;
      })({ ...networks[0] }),
    ]) {
      expect(() =>
        perfProfiles.validateOwnedPerfResourceInventory({
          ...inventory,
          networks: [invalidNetwork, ...networks.slice(1)],
        }),
      ).toThrow(/network/i);
    }
    for (const invalidVolume of [
      {
        ...volumes[0],
        Labels: {
          ...volumes[0].Labels,
          "com.docker.compose.project": "foreign",
        },
      },
      ((volume) => {
        delete volume.Mountpoint;
        return volume;
      })({ ...volumes[0] }),
      { ...volumes[0], Driver: "nfs" },
      { ...volumes[0], Options: { type: "nfs" } },
      { ...volumes[0], Name: `${composeProject}_unexpected` },
      ((volume) => {
        delete volume.Options;
        return volume;
      })({ ...volumes[0] }),
    ]) {
      expect(() =>
        perfProfiles.validateOwnedPerfResourceInventory({
          ...inventory,
          volumes: [invalidVolume, ...volumes.slice(1)],
        }),
      ).toThrow(/volume/i);
    }
    expect(() =>
      perfProfiles.validateOwnedPerfResourceInventory({
        ...inventory,
        networks: networks.slice(1),
      }),
    ).toThrow(/missing expected/i);
    expect(() =>
      perfProfiles.validateOwnedPerfResourceInventory({
        ...inventory,
        volumes: volumes.slice(1),
      }),
    ).toThrow(/missing expected/i);
    const attachedApi = {
      Id: "api-container-id",
      Name: `/${composeProject}-api-1`,
      Config: {
        Labels: {
          "com.docker.compose.project": composeProject,
          "com.docker.compose.service": "api",
          "com.docker.compose.container-number": "1",
        },
      },
      State: { Running: true },
      Mounts: [
        {
          Type: "volume",
          Name: `${composeProject}_vibress_content`,
          Destination: "/repo/content",
          RW: true,
        },
        {
          Type: "volume",
          Name: `${composeProject}_vibress_content`,
          Destination: "/repo/apps/api/content",
          RW: true,
        },
      ],
      NetworkSettings: {
        Networks: {
          [`${composeProject}_frontend`]: { NetworkID: "foreign-network-id" },
        },
      },
    };
    expect(() =>
      perfProfiles.validateOwnedPerfResourceInventory({
        ...inventory,
        containers: [attachedApi],
        allowPartial: true,
      }),
    ).toThrow(/network/i);
    const foreignNetworkAttachment = {
      ...networks[0],
      Containers: { "foreign-container-id": { Name: "foreign-container" } },
    };
    expect(() =>
      perfProfiles.validateOwnedPerfResourceInventory({
        ...inventory,
        networks: [foreignNetworkAttachment, ...networks.slice(1)],
      }),
    ).toThrow(/network/i);
    const attachedApiToOwnedNetwork = {
      ...attachedApi,
      NetworkSettings: {
        Networks: {
          [`${composeProject}_frontend`]: {
            NetworkID: "frontend-network-id",
          },
          [`${composeProject}_backend`]: {
            NetworkID: "backend-network-id",
          },
        },
        Ports: {},
      },
    };
    const attachedInventory = {
      ...inventory,
      networks: [
        {
          ...networks[0],
          Containers: {
            "api-container-id": { Name: `${composeProject}-api-1` },
          },
        },
        {
          ...networks[1],
          Containers: {
            "api-container-id": { Name: `${composeProject}-api-1` },
          },
        },
        ...networks.slice(2),
      ],
      containers: [attachedApiToOwnedNetwork],
      allowPartial: true,
    };
    expect(
      perfProfiles.validateOwnedPerfResourceInventory(attachedInventory),
    ).toBe(true);
    expect(() =>
      perfProfiles.validateOwnedPerfResourceInventory({
        ...attachedInventory,
        containers: [
          {
            ...attachedApiToOwnedNetwork,
            Mounts: attachedApi.Mounts.map((mount, index) =>
              index === 0 ? { ...mount, Name: "foreign-content" } : mount,
            ),
          },
        ],
      }),
    ).toThrow(/mount/i);
    expect(() =>
      perfProfiles.validateOwnedPerfResourceInventory({
        ...inventory,
        containers: [
          {
            Id: "foreign-container",
            Name: `/${composeProject}-foreign-1`,
            Config: {
              Labels: {
                "com.docker.compose.project": composeProject,
                "com.docker.compose.service": "unlisted-service",
                "com.docker.compose.container-number": "1",
              },
            },
          },
        ],
      }),
    ).toThrow(/container|service/i);

    const volumeMountpoint = volumes[0].Mountpoint;
    const foreignBindConsumer = {
      Id: "foreign-bind-consumer",
      Name: "/unrelated-container",
      Mounts: [
        {
          Type: "bind",
          Source: `${volumeMountpoint}/nested`,
          Destination: "/data",
          RW: true,
        },
      ],
    };
    expect(() =>
      perfProfiles.validateOwnedPerfResourceInventory({
        ...inventory,
        allContainers: [foreignBindConsumer],
        allowPartial: true,
      }),
    ).toThrow(/bind.mount.*volume|volume.*bind.mount/i);
  });

  it("checks fixture backing resources before the seeder opens PostgreSQL", () => {
    const seeder = readFileSync(
      new URL("../platform/readiness/seed-perf-dataset.mjs", import.meta.url),
      "utf8",
    );
    const backingResourceCheck = seeder.indexOf(
      "await inspectAndValidatePerfFixtureResources({",
    );
    const postgresPoolOpen = seeder.indexOf(
      'const { Pool } = await import("pg")',
    );

    expect(backingResourceCheck).toBeGreaterThanOrEqual(0);
    expect(backingResourceCheck).toBeLessThan(postgresPoolOpen);
  });

  it("validates the rendered Compose topology before fixture startup", () => {
    const input = {
      config: renderedPerfComposeConfig(),
      fixtureId,
      composeProject,
      tlsPort: "15443",
      postgresPort: "15432",
      redisPort: "16379",
      readinessDir: "/private/fixture",
    };
    const invalidConfigs = [
      ((config) => {
        delete config.services.crm;
        return config;
      })(structuredClone(input.config)),
      {
        ...structuredClone(input.config),
        services: {
          ...structuredClone(input.config.services),
          unexpected: { networks: { frontend: {} } },
        },
      },
      {
        ...structuredClone(input.config),
        networks: {
          ...structuredClone(input.config.networks),
          frontend: { ...input.config.networks.frontend, internal: false },
        },
      },
      {
        ...structuredClone(input.config),
        services: {
          ...structuredClone(input.config.services),
          api: {
            ...input.config.services.api,
            networks: {
              ...input.config.services.api.networks,
              readiness_ingress: {},
            },
          },
        },
      },
      {
        ...structuredClone(input.config),
        services: {
          ...structuredClone(input.config.services),
          web: {
            ...input.config.services.web,
            volumes: [
              ...input.config.services.web.volumes,
              {
                type: "bind",
                source: "/tmp/foreign",
                target: "/foreign",
              },
            ],
          },
        },
      },
      {
        ...structuredClone(input.config),
        services: {
          ...structuredClone(input.config.services),
          web: {
            ...input.config.services.web,
            ports: [
              {
                target: 7778,
                published: "17778",
                host_ip: "0.0.0.0",
                protocol: "tcp",
              },
            ],
          },
        },
      },
      {
        ...structuredClone(input.config),
        services: {
          ...structuredClone(input.config.services),
          gateway: {
            ...input.config.services.gateway,
            ports: [
              {
                ...input.config.services.gateway.ports[0],
                host_ip: "0.0.0.0",
              },
            ],
          },
        },
      },
      null,
      { name: composeProject, services: "not-json-shape" },
    ];

    expect(perfProfiles.validateRenderedPerfComposeConfig(input)).toBe(true);
    for (const config of invalidConfigs) {
      expect(() =>
        perfProfiles.validateRenderedPerfComposeConfig({ ...input, config }),
      ).toThrow();
    }
  });

  it("pins the checked-in gateway template to fixture-local upstreams only", () => {
    const template = readFileSync(
      new URL("../platform/readiness/gateway.conf.template", import.meta.url),
      "utf8",
    );
    const upstreams = [
      ...template.matchAll(/^[ \t]*server[ \t]+([^\r\n;]+);/gm),
    ].map(([, upstream]) => upstream.trim());
    const proxyTargets = [...template.matchAll(/proxy_pass\s+([^;]+);/g)].map(
      ([, target]) => target.trim(),
    );

    expect(upstreams.sort()).toEqual([
      "admin:8080",
      "api:7780",
      "crm:4100",
      "portal:8080",
      "web:7778",
    ]);
    expect([...new Set(proxyTargets)].sort()).toEqual([
      "http://admin_upstream",
      "http://api_upstream",
      "http://crm_upstream",
      "http://portal_upstream",
      "http://web_upstream",
    ]);
    expect(template).toContain("listen 8443 ssl");
    expect(template).toContain("/etc/nginx/readiness-tls/cert.pem");
    expect(template).toContain("/etc/nginx/readiness-tls/key.pem");
    expect(template).not.toMatch(
      /(?:proxy_pass|server)\s+https?:\/\/[^;]*(?:[.:]\d)/i,
    );
  });

  it("mounts the checked-in gateway template and keeps every project network internal", () => {
    const compose = readFileSync(
      new URL("../platform/readiness/compose.yml", import.meta.url),
      "utf8",
    );
    const rootCompose = readFileSync(
      new URL("../../compose.prod.yml", import.meta.url),
      "utf8",
    );

    expect(compose).toContain(
      "./scripts/platform/readiness/gateway.conf.template:/etc/nginx/templates/default.conf.template:ro",
    );
    expect(compose).toContain(
      "${READINESS_DIR}/tls:/etc/nginx/readiness-tls:ro",
    );
    expect(compose).not.toContain("/gateway.conf:");
    expect(compose).toMatch(/frontend:\s*\n\s+internal:\s+true/);
    expect(compose).toMatch(/readiness_ingress:\s*\n\s+internal:\s+true/);
    expect(rootCompose).toMatch(/backend:\s*\n\s+internal:\s+true/);
  });

  it("rejects invalid or insufficient memory and queue telemetry before applying budgets", () => {
    const memPass = evaluateMemoryDrift(
      [
        { service: "api-1", rssMb: 120, cpuPercent: 10, atMs: 1000 },
        { service: "api-1", rssMb: 132, cpuPercent: 15, atMs: 6000 },
        { service: "api-1", rssMb: 145, cpuPercent: 12, atMs: 11000 },
        { service: "worker-1", rssMb: 110, cpuPercent: 5, atMs: 1000 },
        { service: "worker-1", rssMb: 114, cpuPercent: 9, atMs: 6000 },
        { service: "worker-1", rssMb: 118, cpuPercent: 7, atMs: 11000 },
      ],
      256,
    );
    expect(memPass.status).toBe("PASS");
    expect(memPass.services["api-1"].growthMb).toBe(25);
    expect(evaluateMemoryDrift([], Number.NaN).status).toBe("FAIL");

    const memFail = evaluateMemoryDrift(
      [
        { service: "web-1", rssMb: 200, cpuPercent: 1, atMs: 1000 },
        { service: "web-1", rssMb: 400, cpuPercent: 2, atMs: 6000 },
        { service: "web-1", rssMb: 520, cpuPercent: 1, atMs: 11000 },
      ],
      256,
    );
    expect(memFail.status).toBe("FAIL");
    expect(
      evaluateMemoryDrift(
        [{ service: "api-1", rssMb: 100, cpuPercent: 1, atMs: 1000 }],
        256,
        ["api-1", "worker-1"],
      ).status,
    ).toBe("FAIL");
    expect(
      evaluateMemoryDrift([
        { service: "api-1", rssMb: Number.NaN, cpuPercent: 1, atMs: 1000 },
        { service: "api-1", rssMb: 100, cpuPercent: 1, atMs: 6000 },
        { service: "api-1", rssMb: 100, cpuPercent: 1, atMs: 11000 },
      ]).status,
    ).toBe("FAIL");

    const queuePass = evaluateQueueDrain({
      enqueued: 50,
      counts: { completed: 50, failed: 0, missing: 0 },
      waitSamplesMs: Array.from({ length: 50 }, (_, i) => i + 1),
      serviceSamplesMs: Array.from({ length: 50 }, (_, i) => i + 1),
      elapsedMs: 400,
    });
    expect(queuePass.status).toBe("PASS");
    expect(queuePass.drainRps).toBeGreaterThan(100);
    expect(
      evaluateQueueDrain({
        enqueued: 49,
        counts: { completed: 49, failed: 0, missing: 0 },
        waitSamplesMs: Array(49).fill(1),
        serviceSamplesMs: Array(49).fill(1),
        elapsedMs: 1200,
      }).status,
    ).toBe("FAIL");
    expect(
      evaluateQueueDrain({
        enqueued: 50,
        counts: { completed: 50, failed: 0, missing: 0 },
        waitSamplesMs: [],
        serviceSamplesMs: [],
        elapsedMs: 1200,
      }).status,
    ).toBe("FAIL");
    expect(
      evaluateQueueDrain({
        enqueued: 50,
        counts: null,
        waitSamplesMs: [],
        serviceSamplesMs: [],
        elapsedMs: 1200,
      }).status,
    ).toBe("FAIL");
    expect(
      evaluateQueueDrain({
        enqueued: 50,
        counts: { completed: 50, failed: 0, missing: 0 },
        waitSamplesMs: Array(50).fill(Number.POSITIVE_INFINITY),
        serviceSamplesMs: Array(50).fill(1),
        elapsedMs: 1200,
      }).status,
    ).toBe("FAIL");
    expect(
      evaluateQueueDrain({
        enqueued: 50,
        counts: { completed: 50, failed: 0, missing: 0 },
        waitSamplesMs: Array(50).fill(1),
        serviceSamplesMs: Array(50).fill(1),
        elapsedMs: "1200",
      }).status,
    ).toBe("FAIL");
  });

  it("bounds asynchronous cleanup without involving external resources", async () => {
    await expect(
      perfProfiles.withTimeout(Promise.resolve("done"), 50, "unit cleanup"),
    ).resolves.toBe("done");
    await expect(
      perfProfiles.withTimeout(new Promise(() => {}), 5, "unit cleanup"),
    ).rejects.toThrow(/exceeded 5ms/);
  });

  it("consumes work rejection when its timeout is already exhausted", async () => {
    const unhandledRejections = [];
    const onUnhandled = (reason) => unhandledRejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        perfProfiles.withTimeout(
          Promise.reject(new Error("late rejected work")),
          0,
          "expired operation",
        ),
      ).rejects.toThrow(/positive finite number/);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
