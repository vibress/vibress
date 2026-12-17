import { spawnSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockedSpawnSync = vi.hoisted(() =>
  vi.fn(() => ({
    status: 0,
    stdout: "",
    stderr: "",
  })),
);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    default: { ...actual, spawnSync: mockedSpawnSync },
    spawnSync: mockedSpawnSync,
  };
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("M03_LOCAL_FIXTURE", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
  vi.stubEnv("M03_PHYSICAL_COMPONENT", "");
  vi.stubEnv("M03_PHYSICAL_CONTAINER", "");
});

describe("M03 logical archive fixture boundary", () => {
  it("rejects database names outside the disposable namespace before spawning commands", async () => {
    const { m03LogicalArchive } =
      await import("../fixtures/m03-recovery-fixture");
    expect(() => m03LogicalArchive("dump", "ruxbase_db")).toThrow(
      /disposable database namespace/,
    );
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("requires bounded input for restore and no input for dump", async () => {
    const { m03LogicalArchive } =
      await import("../fixtures/m03-recovery-fixture");
    expect(() => m03LogicalArchive("load", "vibress_c01_1234abcd")).toThrow(
      /input is invalid/,
    );
    expect(() =>
      m03LogicalArchive(
        "load",
        "vibress_c01_1234abcd",
        Buffer.alloc(16 * 1024 * 1024 + 1),
      ),
    ).toThrow(/input is invalid/);
    expect(() =>
      m03LogicalArchive(
        "dump",
        "vibress_c01_1234abcd",
        Buffer.from("unexpected"),
      ),
    ).toThrow(/input is invalid/);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("uses the existing isolated Compose fixture for normal logical archives", async () => {
    const { m03LogicalArchive } =
      await import("../fixtures/m03-recovery-fixture");
    const result = m03LogicalArchive("dump", "vibress_s03_bf_1234abcd");
    expect(result.status).toBe(0);
    expect(spawnSync).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining([
        "compose",
        "-f",
        "compose.dev.yml",
        "--dbname",
        "vibress_s03_bf_1234abcd",
      ]),
      expect.objectContaining({ timeout: 20_000, maxBuffer: 16 * 1024 * 1024 }),
    );
  });

  it("uses only the verified physical PG16 container for GitHub logical restore", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("M03_PHYSICAL_COMPONENT", "1");
    vi.stubEnv("M03_PHYSICAL_CONTAINER", "vibress-m03-physical-ci");
    const { m03LogicalArchive } =
      await import("../fixtures/m03-recovery-fixture");
    const result = m03LogicalArchive("dump", "vibress_c01_1234abcd");
    expect(result.status).toBe(0);
    expect(spawnSync).toHaveBeenNthCalledWith(
      1,
      "bash",
      ["tests/fixtures/m03-actual-physical-cluster.sh", "assert-owned"],
      expect.objectContaining({ timeout: 120_000 }),
    );
    expect(spawnSync).toHaveBeenNthCalledWith(
      2,
      "docker",
      [
        "exec",
        "-i",
        "-u",
        "postgres",
        "vibress-m03-physical-ci",
        "pg_dump",
        "-p",
        "5433",
        "-h",
        "/tmp/m03-physical",
        "-U",
        "vibress",
        "--format=custom",
        "--dbname",
        "vibress_c01_1234abcd",
      ],
      expect.objectContaining({ timeout: 20_000, maxBuffer: 16 * 1024 * 1024 }),
    );
  });
});
