import { execFileSync } from "node:child_process";
import os from "node:os";

export const VIBRESS_DISPOSABLE_LABEL = "io.vibress.disposable";
export const VIBRESS_OWNER_LABEL = "io.vibress.owner";
export const VIBRESS_SUITE_LABEL = "io.vibress.suite";
export const VIBRESS_RUN_ID_LABEL = "io.vibress.run-id";
export const VIBRESS_OWNER_PID_LABEL = "io.vibress.owner-pid";
export const VIBRESS_HOST_LABEL = "io.vibress.host";
export const VIBRESS_CREATED_AT_LABEL = "io.vibress.created-at";
export const VIBRESS_MAX_AGE_SECONDS_LABEL = "io.vibress.max-age-seconds";

const DEFAULT_MAX_AGE_SECONDS = 7200; // 2 hours
const PERSISTENT_PROJECT_PATTERN = /^vibress(?:-(?:dogfood|prod|production)(?:$|[-_].*))?$/;

export function isPersistentProject(projectName) {
  const normalized = String(projectName ?? "").trim().toLowerCase();
  if (!normalized) return false;
  return PERSISTENT_PROJECT_PATTERN.test(normalized);
}

export function isPidAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function createRunLabels({
  owner = "vibress-test",
  suite,
  runId,
  ownerPid = process.pid,
  host = os.hostname(),
  maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS,
  now = new Date(),
}) {
  if (!suite || !runId) {
    throw new Error("createRunLabels requires both suite and runId");
  }
  return {
    [VIBRESS_DISPOSABLE_LABEL]: "true",
    [VIBRESS_OWNER_LABEL]: owner,
    [VIBRESS_SUITE_LABEL]: suite,
    [VIBRESS_RUN_ID_LABEL]: runId,
    [VIBRESS_OWNER_PID_LABEL]: String(ownerPid),
    [VIBRESS_HOST_LABEL]: host,
    [VIBRESS_CREATED_AT_LABEL]: now.toISOString(),
    [VIBRESS_MAX_AGE_SECONDS_LABEL]: String(maxAgeSeconds),
  };
}

export function labelsToDockerArgs(labels) {
  const args = [];
  for (const [key, value] of Object.entries(labels)) {
    args.push("--label", `${key}=${value}`);
  }
  return args;
}

/**
 * Determines whether a disposable-labeled container is stale and safe to
 * recover. Active running containers are NEVER treated as stale solely
 * because they carry `io.vibress.disposable=true`.
 */
export function assessDisposableStaleness(
  record,
  {
    nowMs = Date.now(),
    currentHost = os.hostname(),
    checkPidAlive = isPidAlive,
  } = {},
) {
  if (record.project && isPersistentProject(record.project)) {
    return { stale: false, reason: "persistent-project" };
  }
  if (record.disposable !== "true") {
    return { stale: false, reason: "not-disposable" };
  }
  if (record.state === "exited" || record.state === "dead" || record.state === "created") {
    return { stale: true, reason: `inactive-state:${record.state}` };
  }
  if (record.state === "running") {
    if (record.host && record.host === currentHost && record.ownerPid) {
      if (!checkPidAlive(record.ownerPid)) {
        return { stale: true, reason: `owner-pid-dead:${record.ownerPid}` };
      }
      return { stale: false, reason: `active-owner-pid:${record.ownerPid}` };
    }
    const maxAgeSec = Number(record.maxAgeSeconds || DEFAULT_MAX_AGE_SECONDS);
    const createdMs = record.createdAt ? Date.parse(record.createdAt) : NaN;
    if (Number.isFinite(createdMs) && Number.isFinite(maxAgeSec) && maxAgeSec > 0) {
      const ageSec = (nowMs - createdMs) / 1000;
      if (ageSec > maxAgeSec) {
        // Never auto-remove a running container solely because maxAge expired.
        // Flag for explicit operator review to avoid killing active long tests.
        return {
          stale: false,
          reviewRequired: true,
          reason: `review-required:exceeded-max-age:${Math.floor(ageSec)}s>${maxAgeSec}s`,
        };
      }
    }
    return { stale: false, reason: "active-or-unverified-owner" };
  }
  return { stale: false, reason: `unknown-state:${record.state || "empty"}` };
}

/**
 * Registers idempotent cleanup across normal completion, SIGINT, and SIGTERM.
 * Calling `run()` multiple times executes `cleanupFn` at most once.
 * Errors from `cleanupFn` are surfaced to the caller / logged loudly.
 */
export function registerCleanupHandlers(cleanupFn, { processObj = process } = {}) {
  let started = false;
  let promise = null;

  const run = () => {
    if (!started) {
      started = true;
      promise = Promise.resolve().then(() => cleanupFn());
    }
    return promise;
  };

  const onSigint = () => {
    void run()
      .catch((err) => {
        console.error("[disposable-docker] cleanup error on SIGINT:", err);
      })
      .finally(() => {
        if (processObj.exitCode === undefined) processObj.exitCode = 130;
      });
  };
  const onSigterm = () => {
    void run()
      .catch((err) => {
        console.error("[disposable-docker] cleanup error on SIGTERM:", err);
      })
      .finally(() => {
        if (processObj.exitCode === undefined) processObj.exitCode = 143;
      });
  };

  processObj.once("SIGINT", onSigint);
  processObj.once("SIGTERM", onSigterm);

  const dispose = () => {
    processObj.removeListener("SIGINT", onSigint);
    processObj.removeListener("SIGTERM", onSigterm);
  };

  return { run, dispose };
}

/**
 * Removes a disposable container and its anonymous volumes ONLY after
 * resolving its immutable container ID and verifying that its labels confirm
 * it is disposable, non-persistent, and owned by `expectedRunId`.
 */
export function removeOwnedDisposableContainer(
  targetRef,
  expectedRunId,
  { expectedContainerId = null, exec = execFileSync } = {},
) {
  if (!targetRef || !expectedRunId) {
    throw new Error("removeOwnedDisposableContainer requires targetRef and expectedRunId");
  }

  let inspectRaw;
  try {
    inspectRaw = exec(
      "docker",
      [
        "inspect",
        "--format",
        [
          "{{.Id}}",
          `{{index .Config.Labels "${VIBRESS_DISPOSABLE_LABEL}"}}`,
          `{{index .Config.Labels "${VIBRESS_RUN_ID_LABEL}"}}`,
          `{{index .Config.Labels "com.docker.compose.project"}}`,
        ].join("|"),
        targetRef,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  } catch (err) {
    const stderr = String(err?.stderr ?? err?.message ?? "");
    if (/No such object|No such container/i.test(stderr)) {
      return { removed: false, id: null, reason: "not-found" };
    }
    return { removed: false, id: null, reason: "inspect-error", error: stderr.trim() };
  }

  const [id, disposable, runId, composeProject] = inspectRaw.split("|");
  if (!id) {
    return { removed: false, id: null, reason: "missing-immutable-id" };
  }
  if (expectedContainerId && id !== expectedContainerId) {
    return { removed: false, id, reason: "refused-container-id-mismatch" };
  }
  if (composeProject && isPersistentProject(composeProject)) {
    return { removed: false, id, reason: `refused-persistent-project:${composeProject}` };
  }
  if (disposable !== "true") {
    return { removed: false, id, reason: "refused-not-disposable" };
  }
  if (runId !== expectedRunId) {
    return { removed: false, id, reason: `refused-run-id-mismatch:${runId || "none"}` };
  }

  try {
    exec("docker", ["rm", "-f", "-v", id], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { removed: true, id, reason: "removed" };
  } catch (err) {
    const stderr = String(err?.stderr ?? err?.message ?? "");
    return { removed: false, id, reason: "remove-error", error: stderr.trim() };
  }
}
