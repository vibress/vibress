// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { teardownPerfFixture } from "../platform/readiness/teardown-perf-fixture.mjs";

const fixtureId = "a1b2c3d4e5f6";
const composeProject = `vibress-perf-${fixtureId}`;
const identity = {
  contextName: "approved-local",
  endpoint: "unix:///Users/test/.docker/run/docker.sock",
  engineId: "approved-engine",
};

function makeInventory() {
  return {
    containers: [],
    networks: ["frontend", "backend", "readiness_ingress"].map((name) => ({
      Id: `${name}-id`,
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
    })),
    volumes: [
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
    })),
  };
}

function makeApiInventory({
  attachedNetworkNames = ["frontend", "backend"],
  ports = {},
} = {}) {
  const inventory = makeInventory();
  const id = "api-container-id";
  const name = `/${composeProject}-api-1`;
  const networks = Object.fromEntries(
    attachedNetworkNames.map((networkName) => {
      const network = inventory.networks.find(
        ({ Name }) => Name === `${composeProject}_${networkName}`,
      );
      network.Containers[id] = { Name: name };
      return [
        network.Name,
        {
          NetworkID: network.Id,
        },
      ];
    }),
  );
  inventory.containers.push({
    Id: id,
    Name: name,
    Config: {
      Labels: {
        "com.docker.compose.project": composeProject,
        "com.docker.compose.service": "api",
        "com.docker.compose.container-number": "1",
      },
    },
    State: { Running: true },
    HostConfig: { PortBindings: {} },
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
    NetworkSettings: { Networks: networks, Ports: ports },
  });
  return inventory;
}

function makeRuntimeHarness({
  identities = [identity],
  before,
  after = { containers: [], networks: [], volumes: [] },
} = {}) {
  let resolutions = 0;
  let downInvocations = 0;
  let destructiveInvocations = 0;
  const runDocker = vi.fn(async (args) => {
    const joined = args.join(" ");
    const allContainers = (inventory) => [
      ...new Map(
        [...inventory.containers, ...(inventory.allContainers ?? [])].map(
          (container) => [container.Id, container],
        ),
      ).values(),
    ];
    if (joined.startsWith("compose ")) {
      downInvocations += 1;
      destructiveInvocations += 1;
      return { stdout: "" };
    }
    const inventory = downInvocations > 0 ? after : before;
    if (args[0] === "rm" && args[1] === "--force") {
      destructiveInvocations += 1;
      inventory.containers = inventory.containers.filter(
        ({ Id }) => !args.slice(2).includes(Id),
      );
      if (inventory.allContainers) {
        inventory.allContainers = inventory.allContainers.filter(
          ({ Id }) => !args.slice(2).includes(Id),
        );
      }
      for (const network of inventory.networks) {
        for (const id of args.slice(2)) delete network.Containers[id];
      }
      return { stdout: "" };
    }
    if (args[0] === "network" && args[1] === "rm") {
      destructiveInvocations += 1;
      inventory.networks = inventory.networks.filter(
        ({ Id }) => !args.slice(2).includes(Id),
      );
      return { stdout: "" };
    }
    if (args[0] === "volume" && args[1] === "rm") {
      destructiveInvocations += 1;
      inventory.volumes = inventory.volumes.filter(
        ({ Name }) => !args.slice(2).includes(Name),
      );
      return { stdout: "" };
    }
    if (args[0] === "ps") {
      const filterIndex = args.indexOf("--filter");
      const filter = filterIndex < 0 ? "" : (args[filterIndex + 1] ?? "");
      const containers =
        filter.length === 0 ? allContainers(inventory) : inventory.containers;
      if (filter.length === 0) {
        return { stdout: containers.map(({ Id }) => Id).join("\n") };
      }
      const matching = containers.filter((container) => {
        if (filter.startsWith("label=com.docker.compose.project=")) {
          return (
            container.Config?.Labels?.["com.docker.compose.project"] ===
            filter.slice("label=com.docker.compose.project=".length)
          );
        }
        if (filter.startsWith("name=")) {
          return container.Name.includes(filter.slice("name=".length));
        }
        if (filter.startsWith("volume=")) {
          return container.Mounts?.some(
            (mount) =>
              mount.Type === "volume" &&
              mount.Name === filter.slice("volume=".length),
          );
        }
        return false;
      });
      return { stdout: matching.map(({ Id }) => Id).join("\n") };
    }
    if (args[0] === "inspect") {
      return {
        stdout: JSON.stringify(
          allContainers(inventory).filter(({ Id }) =>
            args.slice(1).includes(Id),
          ),
        ),
      };
    }
    if (args[0] === "network" && args[1] === "ls") {
      return { stdout: inventory.networks.map(({ Id }) => Id).join("\n") };
    }
    if (args[0] === "network" && args[1] === "inspect") {
      return {
        stdout: JSON.stringify(
          inventory.networks.filter(({ Id }) => args.slice(2).includes(Id)),
        ),
      };
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return {
        stdout: inventory.volumes.map(({ Name }) => Name).join("\n"),
      };
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      return {
        stdout: JSON.stringify(
          inventory.volumes.filter(({ Name }) => args.slice(2).includes(Name)),
        ),
      };
    }
    throw new Error(`Unexpected Docker call: ${joined}`);
  });
  return {
    runDocker,
    get resolutions() {
      return resolutions;
    },
    get downInvocations() {
      return downInvocations;
    },
    get destructiveInvocations() {
      return destructiveInvocations;
    },
    resolveDockerRuntime: vi.fn(async () => {
      const resolved = identities[Math.min(resolutions, identities.length - 1)];
      resolutions += 1;
      return { ...resolved, runDocker };
    }),
  };
}

function teardownInput() {
  return {
    fixtureId,
    composeProject,
    readinessDir: "/private/fixture",
    tlsPort: "15443",
    postgresPort: "15432",
    redisPort: "16379",
    dockerContext: identity.contextName,
    dockerEndpoint: identity.endpoint,
    dockerEngineId: identity.engineId,
    dockerBinary: "/usr/local/bin/docker",
  };
}

describe("disposable performance fixture teardown", () => {
  it.each([
    ["context", { contextName: "foreign" }],
    ["endpoint", { endpoint: "unix:///Users/test/foreign.sock" }],
    ["Engine ID", { engineId: "foreign-engine" }],
  ])(
    "revalidates Docker identity and refuses teardown after %s drift",
    async (_, drift) => {
      const harness = makeRuntimeHarness({
        identities: [identity, identity, { ...identity, ...drift }],
        before: makeInventory(),
      });

      await expect(
        teardownPerfFixture(teardownInput(), {
          resolveRuntime: harness.resolveDockerRuntime,
        }),
      ).rejects.toThrow(/identity drift/i);
      expect(harness.destructiveInvocations).toBe(0);
    },
  );

  it("refuses a same-name network not owned by this Compose project", async () => {
    const inventory = makeInventory();
    inventory.networks[0].Labels["com.docker.compose.project"] = "foreign";
    const harness = makeRuntimeHarness({
      before: inventory,
      after: makeInventory(),
    });

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveRuntime: harness.resolveDockerRuntime,
      }),
    ).rejects.toThrow(/network/i);
    expect(harness.destructiveInvocations).toBe(0);
  });

  it("refuses a same-name volume not owned by this Compose project", async () => {
    const inventory = makeInventory();
    inventory.volumes[0].Labels["com.docker.compose.project"] = "foreign";
    const harness = makeRuntimeHarness({
      before: inventory,
      after: makeInventory(),
    });

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveRuntime: harness.resolveDockerRuntime,
      }),
    ).rejects.toThrow(/volume/i);
    expect(harness.destructiveInvocations).toBe(0);
  });

  it("refuses unexpected project containers before any destructive command", async () => {
    const inventory = makeInventory();
    inventory.containers.push({
      Id: "unexpected-id",
      Name: `/${composeProject}-unexpected-1`,
      Config: {
        Labels: {
          "com.docker.compose.project": composeProject,
          "com.docker.compose.service": "unexpected",
          "com.docker.compose.container-number": "1",
        },
      },
    });
    const harness = makeRuntimeHarness({ before: inventory });

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveRuntime: harness.resolveDockerRuntime,
      }),
    ).rejects.toThrow(/container|service/i);
    expect(harness.destructiveInvocations).toBe(0);
  });

  it("refuses a foreign container that references a fixture volume", async () => {
    const inventory = makeInventory();
    inventory.containers.push({
      Id: "foreign-volume-user",
      Name: "/unrelated-container",
      Config: {
        Labels: {
          "com.docker.compose.project": "foreign-project",
          "com.docker.compose.service": "other",
          "com.docker.compose.container-number": "1",
        },
      },
      State: { Running: false },
      Mounts: [
        {
          Type: "volume",
          Name: `${composeProject}_postgres_data`,
          Destination: "/data",
          RW: true,
        },
      ],
      NetworkSettings: { Networks: {} },
    });
    const harness = makeRuntimeHarness({ before: inventory });

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveRuntime: harness.resolveDockerRuntime,
      }),
    ).rejects.toThrow(/container/i);
    expect(harness.destructiveInvocations).toBe(0);
  });

  it("refuses a foreign container bind-mounting a fixture volume path", async () => {
    const inventory = makeInventory();
    inventory.allContainers = [
      {
        Id: "foreign-bind-consumer",
        Name: "/unrelated-container",
        Mounts: [
          {
            Type: "bind",
            Source: `${inventory.volumes[0].Mountpoint}/nested`,
            Destination: "/foreign-data",
            RW: true,
          },
        ],
      },
    ];
    const harness = makeRuntimeHarness({ before: inventory });

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveRuntime: harness.resolveDockerRuntime,
      }),
    ).rejects.toThrow(/bind.mount.*volume|volume.*bind.mount/i);
    expect(harness.destructiveInvocations).toBe(0);
  });

  it("refuses an API container attached to the ingress network before teardown", async () => {
    const harness = makeRuntimeHarness({
      before: makeApiInventory({
        attachedNetworkNames: ["frontend", "readiness_ingress"],
      }),
    });

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveRuntime: harness.resolveDockerRuntime,
      }),
    ).rejects.toThrow(/network/i);
    expect(harness.destructiveInvocations).toBe(0);
  });

  it.each([
    [
      "an extra published port",
      { "7777/tcp": [{ HostIp: "127.0.0.1", HostPort: "17777" }] },
    ],
    [
      "a non-loopback published port",
      { "7777/tcp": [{ HostIp: "0.0.0.0", HostPort: "17777" }] },
    ],
  ])(
    "refuses an API container with %s before teardown",
    async (_description, ports) => {
      const harness = makeRuntimeHarness({
        before: makeApiInventory({ ports }),
      });

      await expect(
        teardownPerfFixture(teardownInput(), {
          resolveRuntime: harness.resolveDockerRuntime,
        }),
      ).rejects.toThrow(/port/i);
      expect(harness.destructiveInvocations).toBe(0);
    },
  );

  it("removes only inventoried resources through the pinned Engine CLI", async () => {
    const harness = makeRuntimeHarness({
      before: makeApiInventory(),
    });

    await teardownPerfFixture(teardownInput(), {
      resolveRuntime: harness.resolveDockerRuntime,
    });

    expect(
      harness.runDocker.mock.calls.some(([args]) => args[0] === "compose"),
    ).toBe(false);
    expect(harness.destructiveInvocations).toBe(3);
    expect(
      harness.runDocker.mock.calls.find(
        ([args]) => args[0] === "rm" && args[1] === "--force",
      )?.[0],
    ).toEqual(["rm", "--force", "api-container-id"]);
  });

  it("removes inventoried resources and verifies none remain", async () => {
    const harness = makeRuntimeHarness({
      before: makeApiInventory(),
      after: { containers: [], networks: [], volumes: [] },
    });

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveRuntime: harness.resolveDockerRuntime,
      }),
    ).resolves.toEqual({ status: "PASS", composeProject });
    expect(harness.downInvocations).toBe(0);
    expect(harness.destructiveInvocations).toBe(3);
    expect(harness.resolveDockerRuntime).toHaveBeenCalledTimes(8);
    expect(
      harness.runDocker.mock.calls.find(
        ([args]) => args[0] === "network" && args[1] === "rm",
      )?.[0],
    ).toEqual([
      "network",
      "rm",
      "frontend-id",
      "backend-id",
      "readiness_ingress-id",
    ]);
    expect(
      harness.runDocker.mock.calls.find(
        ([args]) => args[0] === "volume" && args[1] === "rm",
      )?.[0],
    ).toEqual([
      "volume",
      "rm",
      `${composeProject}_postgres_data`,
      `${composeProject}_postgres_wal`,
      `${composeProject}_redis_data`,
      `${composeProject}_vibress_content`,
      `${composeProject}_s3_data`,
    ]);
  });

  it("rejects a reserved teardown port before Docker resolution", async () => {
    const resolveDockerRuntime = vi.fn();

    await expect(
      teardownPerfFixture(
        {
          ...teardownInput(),
          postgresPort: "5432",
        },
        { resolveDockerRuntime },
      ),
    ).rejects.toThrow(/READINESS_PG_PORT/);
    expect(resolveDockerRuntime).not.toHaveBeenCalled();
  });

  it("requires the helper's Docker CLI to match the independently verified executable", async () => {
    const resolveDockerCli = vi.fn(async () => "/trusted/docker");
    const resolveDockerRuntime = vi.fn();

    await expect(
      teardownPerfFixture(teardownInput(), {
        resolveDockerCli,
        resolveDockerRuntime,
      }),
    ).rejects.toThrow(/unverified Docker CLI/);
    expect(resolveDockerCli).toHaveBeenCalledOnce();
    expect(resolveDockerRuntime).not.toHaveBeenCalled();
  });
});