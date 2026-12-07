/**
 * Proposed local release trust checkpoint and file handoff (Linux).
 * Not a production trust service, approval mechanism, or publisher.
 * Both directories and their ancestors must be operator-controlled.
 */
import { constants, openSync, closeSync, readSync, writeFileSync, fsyncSync,
  fstatSync, lstatSync, realpathSync, mkdirSync, rmdirSync, renameSync,
  unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { canonicalBytes, sha256 } from "./verify-detached-release-authority.mjs";
import { verifyReleaseTrustSnapshot } from "./verify-release-trust-snapshot.mjs";

const MAX = 64 * 1024;
const CHECKPOINT = "checkpoint.json";
const LOCK = ".checkpoint-lock";

function require(condition, message) {
  if (!condition) throw new Error(message);
}

function privateDirectory(dir) {
  require(process.platform === "linux" && typeof process.getuid === "function", "Linux operator host required");
  require(typeof dir === "string" && path.isAbsolute(dir) && path.normalize(dir) === dir &&
    realpathSync(dir) === dir, "Expected absolute canonical directory");
  const info = lstatSync(dir);
  require(info.isDirectory() && info.uid === process.getuid() &&
    (info.mode & 0o777) === 0o700, "Expected private operator-owned directory");
  return dir;
}

function readPrivate(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    require(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
      (info.mode & 0o777) === 0o600 && info.size > 0 && info.size <= limit, "Unsafe trust file");
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    require(size === info.size && size <= limit, "Trust file changed or exceeded limit");
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}

function syncDirectory(dir) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function digest(value) {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

function list(value) {
  return Array.isArray(value) && value.length <= 256 && value.every(digest) &&
    value.every((v, i) => i === 0 || value[i - 1] < v);
}

function readCheckpoint(dir) {
  const bytes = readPrivate(path.join(dir, CHECKPOINT), MAX);
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const names = ["schemaVersion", "repository", "rootKeyDigest", "sequence", "snapshotDigest",
    "revokedKeyDigests", "revokedRecordDigests"];
  require(data && typeof data === "object" && Object.keys(data).length === names.length &&
    names.every((name) => Object.hasOwn(data, name)) &&
    data.schemaVersion === 1 && data.repository === "vibress/vibress" &&
    digest(data.rootKeyDigest) && digest(data.snapshotDigest) &&
    Number.isSafeInteger(data.sequence) && data.sequence > 0 &&
    list(data.revokedKeyDigests) && list(data.revokedRecordDigests) &&
    canonicalBytes(data).equals(bytes), "Invalid checkpoint");
  return data;
}

function writeCheckpoint(dir, next) {
  const tmp = path.join(dir, ".checkpoint-" + randomUUID());
  let created = false;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    created = true;
    try {
      writeFileSync(fd, canonicalBytes(next));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path.join(dir, CHECKPOINT));
    created = false;
    syncDirectory(dir);
  } finally {
    if (created) unlinkSync(tmp);
  }
}

function exists(file) {
  try { lstatSync(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function accept({ stateDirectory, distributionDirectory, trusted, now }, initialize) {
  const state = privateDirectory(stateDirectory);
  const distribution = privateDirectory(distributionDirectory);
  require(state !== distribution && !state.startsWith(distribution + "/") &&
    !distribution.startsWith(state + "/"), "Separate state and distribution directories required");
  require(trusted && typeof trusted === "object" &&
    Object.keys(trusted).length === 3 &&
    ["rootKeyDigest", "currentSnapshotDigest", "minimumSequence"].every((k) => Object.hasOwn(trusted, k)) &&
    digest(trusted.rootKeyDigest) && digest(trusted.currentSnapshotDigest) &&
    Number.isSafeInteger(trusted.minimumSequence) && trusted.minimumSequence > 0, "Invalid independent trust pins");
  const lock = path.join(state, LOCK);
  // No waiting or automatic stale-lock removal. Crash recovery is an operator
  // procedure; never guess that another process no longer owns the lock.
  mkdirSync(lock, { mode: 0o700 });
  try {
    const checkpointPath = path.join(state, CHECKPOINT);
    if (initialize) require(!exists(checkpointPath), "Checkpoint already exists");
    const previous = initialize ? null : readCheckpoint(state);
    if (previous) require(previous.rootKeyDigest === trusted.rootKeyDigest, "Root rotation requires separate recovery policy");
    const payload = readPrivate(path.join(distribution, "snapshot.json"), MAX);
    const rootKey = readPrivate(path.join(distribution, "root.der"), 128);
    const signature = readPrivate(path.join(distribution, "snapshot.sig"), 64);
    const verified = verifyReleaseTrustSnapshot({ payload, rootKey, signature, now, trusted: {
      ...trusted, minimumSequence: Math.max(trusted.minimumSequence, previous?.sequence ?? 1),
    } });
    const data = JSON.parse(payload.toString("utf8"));
    if (previous) {
      require(verified.sequence !== previous.sequence ||
        verified.snapshotDigest === previous.snapshotDigest, "Trust sequence equivocation");
      for (const group of ["revokedKeyDigests", "revokedRecordDigests"]) {
        require(previous[group].every((pin) => data[group].includes(pin)), "Revocation history regression");
      }
    }
    const next = { schemaVersion: 1, repository: "vibress/vibress",
      rootKeyDigest: sha256(rootKey), sequence: verified.sequence, snapshotDigest: verified.snapshotDigest,
      revokedKeyDigests: data.revokedKeyDigests, revokedRecordDigests: data.revokedRecordDigests };
    if (!previous || previous.snapshotDigest !== next.snapshotDigest) writeCheckpoint(state, next);
    return Object.freeze({ status: "TRUST_CHECKPOINT_VERIFIED_NOT_AUTHORIZATION",
      sequence: next.sequence, snapshotDigest: next.snapshotDigest, expiresAt: verified.expiresAt });
  } finally {
    rmdirSync(lock);
    syncDirectory(state);
  }
}

// Explicit one-time bootstrap, never used by ordinary acceptance. External
// trust pins and minimum sequence must be provisioned independently.
export function initializeTrustCheckpoint(options) {
  return accept(options, true);
}

export function acceptTrustCheckpoint(options) {
  return accept(options, false);
}
