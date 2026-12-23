/**
 * Real Docker integration test for Vibress disposable container lifecycle.
 *
 * Skips cleanly when `VIBRESS_RUN_DOCKER_LIFECYCLE_TESTS !== "true"` so
 * normal unit suites do not require a writable Docker daemon.
 * Uses only a locally present lightweight image (default: nginx:1.27-alpine).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  assessDisposableStaleness,
  createRunLabels,
  labelsToDockerArgs,
  registerCleanupHandlers,
  removeOwnedDisposableContainer,
} from "../lib/disposable-docker.mjs";

const ENABLED = process.env.VIBRESS_RUN_DOCKER_LIFECYCLE_TESTS === "true";
const IMAGE = process.env.VIBRESS_LIFECYCLE_TEST_IMAGE || "nginx:1.27-alpine";

function docker(args) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function containerExists(id) {
  try {
    docker(["inspect", id]);
    return true;
  } catch {
    return false;
  }
}

test("real Docker: lifecycle success, concurrent isolation, active protection, and idempotent cleanup", { skip: !ENABLED }, async () => {
  const runA = `lc-a-${randomBytes(4).toString("hex")}`;
  const runB = `lc-b-${randomBytes(4).toString("hex")}`;
  const nameA = `vibress-lc-test-${runA}`;
  const nameB = `vibress-lc-test-${runB}`;

  const labelsA = createRunLabels({ suite: "lifecycle-it", runId: runA });
  const labelsB = createRunLabels({ suite: "lifecycle-it", runId: runB });

  const idA = docker(["run", "-d", ...labelsToDockerArgs(labelsA), "--name", nameA, IMAGE, "sleep", "120"]);
  const idB = docker(["run", "-d", ...labelsToDockerArgs(labelsB), "--name", nameB, IMAGE, "sleep", "120"]);

  const cleanupA = registerCleanupHandlers(() =>
    removeOwnedDisposableContainer(idA, runA, { expectedContainerId: idA }),
  );
  const cleanupB = registerCleanupHandlers(() =>
    removeOwnedDisposableContainer(idB, runB, { expectedContainerId: idB }),
  );

  try {
    // 1. Active container with live owner PID must NOT be classified stale.
    const activeCheck = assessDisposableStaleness({
      state: "running",
      disposable: "true",
      project: "",
      host: labelsA["io.vibress.host"],
      ownerPid: String(process.pid),
      createdAt: labelsA["io.vibress.created-at"],
      maxAgeSeconds: "3600",
    });
    assert.equal(activeCheck.stale, false);

    // 2. Concurrent run B cannot delete run A's container.
    const crossDelete = removeOwnedDisposableContainer(idA, runB);
    assert.equal(crossDelete.removed, false);
    assert.match(crossDelete.reason, /run-id-mismatch/);
    assert.equal(containerExists(idA), true);

    // 3. Persistent project container must not be removed (if vibress-postgres-1 exists).
    if (containerExists("vibress-postgres-1")) {
      const refPersistent = removeOwnedDisposableContainer("vibress-postgres-1", runA);
      assert.equal(refPersistent.removed, false);
      assert.match(refPersistent.reason, /refused-persistent-project/);
    }

    // 4. Idempotent cleanup of A removes A while B remains running.
    const first = await cleanupA.run();
    const second = await cleanupA.run();
    assert.equal(first.removed, true);
    assert.equal(second.removed, true);
    assert.equal(containerExists(idA), false);
    assert.equal(containerExists(idB), true);
  } finally {
    await cleanupA.run().catch(() => undefined);
    await cleanupB.run().catch(() => undefined);
    cleanupA.dispose();
    cleanupB.dispose();
  }
  assert.equal(containerExists(idB), false);
});

test("real Docker: SIGINT cancellation cleans up owned container", { skip: !ENABLED }, async () => {
  const runId = `lc-sig-${randomBytes(4).toString("hex")}`;
  const name = `vibress-lc-test-${runId}`;
  const labels = createRunLabels({ suite: "lifecycle-it", runId });
  const id = docker(["run", "-d", ...labelsToDockerArgs(labels), "--name", name, IMAGE, "sleep", "120"]);

  const fakeProcess = new EventEmitter();
  fakeProcess.exitCode = undefined;
  const handler = registerCleanupHandlers(
    () => removeOwnedDisposableContainer(id, runId, { expectedContainerId: id }),
    { processObj: fakeProcess },
  );

  fakeProcess.emit("SIGINT");
  await new Promise((r) => setTimeout(r, 1500));
  handler.dispose();

  assert.equal(fakeProcess.exitCode, 130);
  assert.equal(containerExists(id), false);
});

test("real Docker: stale recovery detects dead owner PID", { skip: !ENABLED }, async () => {
  const runId = `lc-stale-${randomBytes(4).toString("hex")}`;
  const name = `vibress-lc-test-${runId}`;
  const labels = createRunLabels({
    suite: "lifecycle-it",
    runId,
    ownerPid: 999999, // confirmed non-existent PID
  });
  const id = docker(["run", "-d", ...labelsToDockerArgs(labels), "--name", name, IMAGE, "sleep", "120"]);

  try {
    const staleness = assessDisposableStaleness({
      state: "running",
      disposable: "true",
      project: "",
      host: labels["io.vibress.host"],
      ownerPid: "999999",
    });
    assert.equal(staleness.stale, true);
    assert.match(staleness.reason, /owner-pid-dead/);
    const removed = removeOwnedDisposableContainer(id, runId, { expectedContainerId: id });
    assert.equal(removed.removed, true);
  } finally {
    removeOwnedDisposableContainer(id, runId, { expectedContainerId: id });
  }
  assert.equal(containerExists(id), false);
});

test("real Docker: failed execution still cleans up owned container and preserves primary error", { skip: !ENABLED }, async () => {
  const runId = `lc-fail-${randomBytes(4).toString("hex")}`;
  const name = `vibress-lc-test-${runId}`;
  const labels = createRunLabels({ suite: "lifecycle-it", runId });
  const id = docker(["run", "-d", ...labelsToDockerArgs(labels), "--name", name, IMAGE, "sleep", "120"]);
  const handler = registerCleanupHandlers(() =>
    removeOwnedDisposableContainer(id, runId, { expectedContainerId: id }),
  );

  let caught = null;
  try {
    throw new Error("simulated-test-failure-preserve-me");
  } catch (err) {
    caught = err;
  } finally {
    await handler.run();
    handler.dispose();
  }

  assert.match(caught?.message ?? "", /simulated-test-failure-preserve-me/);
  assert.equal(containerExists(id), false);
});

test("real Docker: SIGTERM cancellation cleans up owned container", { skip: !ENABLED }, async () => {
  const runId = `lc-term-${randomBytes(4).toString("hex")}`;
  const name = `vibress-lc-test-${runId}`;
  const labels = createRunLabels({ suite: "lifecycle-it", runId });
  const id = docker(["run", "-d", ...labelsToDockerArgs(labels), "--name", name, IMAGE, "sleep", "120"]);

  const fakeProcess = new EventEmitter();
  fakeProcess.exitCode = undefined;
  const handler = registerCleanupHandlers(
    () => removeOwnedDisposableContainer(id, runId, { expectedContainerId: id }),
    { processObj: fakeProcess },
  );

  fakeProcess.emit("SIGTERM");
  await new Promise((r) => setTimeout(r, 1500));
  handler.dispose();

  assert.equal(fakeProcess.exitCode, 143);
  assert.equal(containerExists(id), false);
});
