import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  assessDisposableStaleness,
  createRunLabels,
  isPersistentProject,
  labelsToDockerArgs,
  registerCleanupHandlers,
  removeOwnedDisposableContainer,
} from "../lib/disposable-docker.mjs";
import {
  isDisposableContainerRecord,
  isDisposableVibressNetwork,
} from "../dev-resources.mjs";

test("createRunLabels attaches owner, suite, run-id, owner-pid, host, max-age, disposable, and timestamp", () => {
  const labels = createRunLabels({
    suite: "oidc",
    runId: "abc123",
    ownerPid: 4242,
    host: "dev-mac",
    maxAgeSeconds: 300,
    now: new Date("2026-12-23T18:00:00.000Z"),
  });
  assert.equal(labels["io.vibress.disposable"], "true");
  assert.equal(labels["io.vibress.owner"], "vibress-test");
  assert.equal(labels["io.vibress.suite"], "oidc");
  assert.equal(labels["io.vibress.run-id"], "abc123");
  assert.equal(labels["io.vibress.owner-pid"], "4242");
  assert.equal(labels["io.vibress.host"], "dev-mac");
  assert.equal(labels["io.vibress.max-age-seconds"], "300");
  assert.equal(labels["io.vibress.created-at"], "2026-12-23T18:00:00.000Z");

  const args = labelsToDockerArgs(labels);
  assert.ok(args.includes("--label"));
  assert.ok(args.includes("io.vibress.disposable=true"));
  assert.ok(args.includes("io.vibress.run-id=abc123"));
});

test("registerCleanupHandlers is idempotent and preserves first signal exit code", async () => {
  let count = 0;
  const fakeProcess = new EventEmitter();
  fakeProcess.exitCode = undefined;

  const handler = registerCleanupHandlers(
    async () => {
      count += 1;
    },
    { processObj: fakeProcess },
  );

  await handler.run();
  await handler.run();
  fakeProcess.emit("SIGINT");
  fakeProcess.emit("SIGTERM");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(count, 1);
  assert.equal(fakeProcess.exitCode, 130);
  handler.dispose();
});

test("active running disposable container with live owner PID is PROTECTED", () => {
  const result = assessDisposableStaleness(
    {
      state: "running",
      disposable: "true",
      project: "",
      host: "dev-mac",
      ownerPid: "9999",
      createdAt: "2026-12-23T18:00:00.000Z",
      maxAgeSeconds: "3600",
    },
    {
      nowMs: Date.parse("2026-12-23T18:05:00.000Z"),
      currentHost: "dev-mac",
      checkPidAlive: () => true,
    },
  );
  assert.equal(result.stale, false);
  assert.match(result.reason, /active-owner-pid/);
});

test("running disposable container with dead owner PID on same host is STALE", () => {
  const result = assessDisposableStaleness(
    {
      state: "running",
      disposable: "true",
      project: "",
      host: "dev-mac",
      ownerPid: "9999",
    },
    {
      currentHost: "dev-mac",
      checkPidAlive: () => false,
    },
  );
  assert.equal(result.stale, true);
  assert.match(result.reason, /owner-pid-dead/);
});

test("running disposable container on another host is protected until max-age expires", () => {
  const fresh = assessDisposableStaleness(
    {
      state: "running",
      disposable: "true",
      project: "",
      host: "other-host",
      createdAt: "2026-12-23T18:00:00.000Z",
      maxAgeSeconds: "3600",
    },
    {
      nowMs: Date.parse("2026-12-23T18:30:00.000Z"),
      currentHost: "dev-mac",
    },
  );
  assert.equal(fresh.stale, false);

  const expired = assessDisposableStaleness(
    {
      state: "running",
      disposable: "true",
      project: "",
      host: "other-host",
      createdAt: "2026-12-23T16:00:00.000Z",
      maxAgeSeconds: "3600",
    },
    {
      nowMs: Date.parse("2026-12-23T18:30:00.000Z"),
      currentHost: "dev-mac",
    },
  );
  // Active running containers must NEVER be auto-removed solely due to max age.
  assert.equal(expired.stale, false);
  assert.equal(expired.reviewRequired, true);
  assert.match(expired.reason, /review-required:exceeded-max-age/);
});

test("removeOwnedDisposableContainer removes by immutable ID and refuses mismatch/persistent", () => {
  const calls = [];
  const immutableId = "abc123def456";
  const exec = (cmd, args) => {
    calls.push([cmd, args]);
    if (args[0] === "inspect") return `${immutableId}|true|run-1|\n`;
    return "";
  };

  const ok = removeOwnedDisposableContainer("vibress-oidc-1", "run-1", {
    expectedContainerId: immutableId,
    exec,
  });
  assert.deepEqual(ok, { removed: true, id: immutableId, reason: "removed" });
  assert.deepEqual(calls[1], ["docker", ["rm", "-f", "-v", immutableId]]);

  const badId = removeOwnedDisposableContainer("vibress-oidc-1", "run-1", {
    expectedContainerId: "different-id",
    exec,
  });
  assert.equal(badId.removed, false);
  assert.equal(badId.reason, "refused-container-id-mismatch");

  const mismatch = removeOwnedDisposableContainer("vibress-oidc-1", "run-2", { exec });
  assert.equal(mismatch.removed, false);
  assert.match(mismatch.reason, /run-id-mismatch/);
});

test("removeOwnedDisposableContainer surfaces docker remove errors instead of silently succeeding", () => {
  const exec = (_cmd, args) => {
    if (args[0] === "inspect") return "id-1|true|run-1|\n";
    const err = new Error("rm failed");
    err.stderr = "read-only file system";
    throw err;
  };
  const res = removeOwnedDisposableContainer("vibress-oidc-1", "run-1", { exec });
  assert.equal(res.removed, false);
  assert.equal(res.reason, "remove-error");
  assert.match(res.error, /read-only file system/);
});

test("removeOwnedDisposableContainer refuses persistent projects and non-disposable containers", () => {
  const persistentExec = () => "id-p|true|run-1|vibress-dogfood\n";
  const r1 = removeOwnedDisposableContainer("vibress-dogfood-postgres-1", "run-1", {
    exec: persistentExec,
  });
  assert.equal(r1.removed, false);
  assert.match(r1.reason, /refused-persistent-project/);

  const nonDispExec = () => "id-x|false|run-1|\n";
  const r2 = removeOwnedDisposableContainer("ruxbase_ci", "run-1", {
    exec: nonDispExec,
  });
  assert.equal(r2.removed, false);
  assert.equal(r2.reason, "refused-not-disposable");

  assert.equal(isPersistentProject("vibress"), true);
  assert.equal(isPersistentProject("vibress-dogfood"), true);
  assert.equal(isPersistentProject("vibress-dogfood-2"), true);
  assert.equal(isPersistentProject("vibress-prod-eu"), true);
  assert.equal(isPersistentProject("vibress-production_1"), true);
  assert.equal(isPersistentProject("vibress-oidc-test"), false);
});

test("failed network inspection is never misclassified as empty/cleanable", () => {
  assert.equal(
    isDisposableVibressNetwork({
      name: "vibress-qa-perf-net",
      containers: null,
      inspectError: true,
    }),
    false,
  );
});

test("dev-resources filters never match persistent stacks or unrelated projects", () => {
  assert.equal(
    isDisposableContainerRecord({
      name: "ruxbase_ci",
      state: "exited",
      project: "",
      disposable: "",
    }),
    false,
  );
  assert.equal(
    isDisposableContainerRecord({
      name: "rbtest-pg17",
      state: "exited",
      project: "",
      disposable: "",
    }),
    false,
  );
  assert.equal(
    isDisposableContainerRecord({
      name: "vibress-postgres-1",
      state: "exited",
      project: "vibress",
      disposable: "",
    }),
    false,
  );
  assert.equal(
    isDisposableContainerRecord({
      name: "vibress-qa-pg16-5434",
      state: "exited",
      project: "",
      disposable: "",
    }),
    true,
  );
  assert.equal(
    isDisposableVibressNetwork({ name: "supabase_network_lyaqti", containers: 0 }),
    false,
  );
  assert.equal(
    isDisposableVibressNetwork({ name: "vibress_default", containers: 0 }),
    false,
  );
  assert.equal(
    isDisposableVibressNetwork({ name: "vibress-dogfood_backend", containers: 0 }),
    false,
  );
  assert.equal(
    isDisposableVibressNetwork({ name: "vibress-qa-perf-net", containers: 0 }),
    true,
  );
});
