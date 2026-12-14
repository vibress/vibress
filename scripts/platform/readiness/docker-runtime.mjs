import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseDockerSocketOwners } from "./perf-profiles.mjs";

const execFileAsync = promisify(execFile);
const INSPECTION_TIMEOUT_MS = 5_000;
const DOCKER_TEAM_IDENTIFIER = "9BNSXJN65R";

async function verifyDockerSignature(executable, exec, env) {
  await exec("/usr/bin/codesign", ["--verify", "--strict", executable], {
    timeout: INSPECTION_TIMEOUT_MS,
    env,
  });
  const { stdout, stderr } = await exec(
    "/usr/bin/codesign",
    ["--display", "--verbose=4", executable],
    { timeout: INSPECTION_TIMEOUT_MS, env },
  );
  const details = `${stdout ?? ""}\n${stderr ?? ""}`;
  if (
    !new RegExp(`^TeamIdentifier=${DOCKER_TEAM_IDENTIFIER}$`, "m").test(details)
  ) {
    throw new Error("Executable is not signed by Docker Inc");
  }
  return DOCKER_TEAM_IDENTIFIER;
}

export async function resolveDockerCli({
  pathValue = process.env.PATH ?? "",
  platform = process.platform,
  uid = process.getuid?.(),
  homeDir = os.homedir(),
  realpathPath = realpath,
  statPath = stat,
  exec = execFileAsync,
} = {}) {
  const pathEntries = pathValue.split(path.delimiter);
  if (pathEntries.some((entry) => !path.isAbsolute(entry))) {
    throw new Error("Docker PATH contains an ambiguous relative entry");
  }
  let executable;
  for (const entry of pathEntries) {
    try {
      executable = await realpathPath(path.join(entry, "docker"));
      break;
    } catch {
      // An absent Docker CLI candidate is not an executable selection.
    }
  }
  if (!executable) throw new Error("Docker CLI executable was not found");
  const executableStat = await statPath(executable);
  const approvedPath =
    platform === "darwin"
      ? executable ===
          "/Applications/Docker.app/Contents/Resources/bin/docker" ||
        executable ===
          `${homeDir.replace(/\/+$/, "")}/Applications/Docker.app/Contents/Resources/bin/docker`
      : platform === "linux" &&
        ["/usr/bin/docker", "/usr/local/bin/docker"].includes(executable);
  if (
    !approvedPath ||
    !executableStat.isFile() ||
    !Number.isSafeInteger(executableStat.uid) ||
    !Number.isSafeInteger(executableStat.mode) ||
    (executableStat.mode & 0o111) === 0 ||
    (executableStat.mode & 0o022) !== 0 ||
    (platform === "darwin" &&
      executableStat.uid !== 0 &&
      executableStat.uid !== uid) ||
    (platform === "linux" && executableStat.uid !== 0)
  ) {
    throw new Error("Refusing unapproved Docker CLI executable");
  }
  if (platform === "darwin") await verifyDockerSignature(executable, exec);
  return executable;
}

export async function inspectDockerSocketOwner(
  socketPath,
  {
    platform = process.platform,
    homeDir = os.homedir(),
    exec = execFileAsync,
    statPath = stat,
    env,
  } = {},
) {
  const socket = await statPath(socketPath);
  if (!socket.isSocket()) {
    throw new Error("Docker endpoint is not a local Unix socket");
  }
  const lsofPath = platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
  const { stdout } = await exec(
    lsofPath,
    ["-nP", "-U", "-Fpcun", "+c", "0", socketPath],
    { timeout: INSPECTION_TIMEOUT_MS, env },
  );
  const owners = parseDockerSocketOwners(stdout, socketPath);
  if (owners.length !== 1) {
    throw new Error("Docker socket owner is missing or ambiguous");
  }
  const [owner] = owners;
  const { stdout: executableOutput } = await exec(
    lsofPath,
    ["-a", "-p", String(owner.pid), "-d", "txt", "-Fn"],
    { timeout: INSPECTION_TIMEOUT_MS, env },
  );
  const executable = String(executableOutput ?? "")
    .split(/\r?\n/)
    .find((line) => line.startsWith("n") && line.length > 1)
    ?.slice(1);
  if (!executable?.startsWith("/") || executable.endsWith(" (deleted)")) {
    throw new Error("Unable to verify Docker socket owner executable");
  }
  const executableStat = await statPath(executable);
  if (!executableStat.isFile()) {
    throw new Error("Docker socket owner executable is not a regular file");
  }
  let codeSignatureValid = false;
  if (platform === "darwin") {
    const roots = [
      "/Applications/Docker.app/Contents/MacOS/com.docker.backend",
      `${homeDir.replace(/\/+$/, "")}/Applications/Docker.app/Contents/MacOS/com.docker.backend`,
    ];
    if (!roots.includes(executable)) {
      throw new Error("Docker socket owner is not Docker Desktop");
    }
    const teamIdentifier = await verifyDockerSignature(executable, exec, env);
    codeSignatureValid = true;
    return {
      ...owner,
      executable,
      executableUid: executableStat.uid,
      executableMode: executableStat.mode,
      codeSignatureValid,
      teamIdentifier,
    };
  }
  return {
    ...owner,
    executable,
    executableUid: executableStat.uid,
    executableMode: executableStat.mode,
    codeSignatureValid,
  };
}
