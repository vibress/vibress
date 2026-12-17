import { spawnSync } from "node:child_process";

const physicalFixture = "tests/fixtures/m03-actual-physical-cluster.sh";
export const isLocalM03Fixture = process.env.M03_LOCAL_FIXTURE === "I_CONFIRM_ISOLATED_LINUX_CONTAINER";

export function m03PhysicalCommand(...args: string[]): void {
  const result = spawnSync("bash", [physicalFixture, ...args], { encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) {
    throw new Error(`M03 physical fixture failed [${args[0]}]: ${result.error ?? ""} ${result.stdout} ${result.stderr}`);
  }
  if (result.stdout.trim()) console.info(result.stdout.trim());
}

export function m03LogicalArchive(action: "dump" | "load", database: string, input?: Buffer) {
  const allowedDatabase = /^vibress_s03_[a-z0-9]+_[0-9a-f]{8}$/.test(database) ||
    /^vibress_c01_[0-9a-f]{8}(?:_restore)?$/.test(database);
  if (!allowedDatabase) {
    throw new Error("Logical archive target is outside the disposable database namespace");
  }
  if ((action === "dump" && input !== undefined) || (action === "load" && (!input || input.length > 16 * 1024 * 1024))) {
    throw new Error("Logical archive input is invalid or exceeds the disposable fixture bound");
  }
  const ciPhysicalFixture = process.env.GITHUB_ACTIONS === "true" &&
    process.env.M03_PHYSICAL_COMPONENT === "1" &&
    process.env.M03_PHYSICAL_CONTAINER === "vibress-m03-physical-ci";
  if (ciPhysicalFixture) m03PhysicalCommand("assert-owned");
  const command = isLocalM03Fixture ? "bash" : "docker";
  const args = isLocalM03Fixture
    ? [physicalFixture, action, database]
    : ciPhysicalFixture
      ? ["exec", "-i", "-u", "postgres", "vibress-m03-physical-ci",
        ...(action === "dump" ? ["pg_dump", "-p", "5433", "-h", "/tmp/m03-physical", "-U", "vibress", "--format=custom"] : ["pg_restore", "-p", "5433", "-h", "/tmp/m03-physical", "-U", "vibress", "--exit-on-error", "--single-transaction"]),
        "--dbname", database]
      : [
        "compose", "-f", "compose.dev.yml", "exec", "-T", "postgres",
        ...(action === "dump" ? ["pg_dump", "-U", "vibress", "--format=custom"] : ["pg_restore", "-U", "vibress", "--exit-on-error", "--single-transaction"]),
        "--dbname", database,
      ];
  return spawnSync(command, args, { input, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
}
