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
  const command = isLocalM03Fixture ? "bash" : "docker";
  const args = isLocalM03Fixture ? [physicalFixture, action, database] : [
    "compose", "-f", "compose.dev.yml", "exec", "-T", "postgres",
    ...(action === "dump" ? ["pg_dump", "-U", "vibress", "--format=custom"] : ["pg_restore", "-U", "vibress", "--exit-on-error", "--single-transaction"]),
    "--dbname", database,
  ];
  return spawnSync(command, args, { input, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
}
