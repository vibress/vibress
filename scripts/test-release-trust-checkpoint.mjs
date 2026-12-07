import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { canonicalBytes, sha256 } from "./verify-detached-release-authority.mjs";
import { initializeTrustCheckpoint, acceptTrustCheckpoint } from "./release-trust-checkpoint.mjs";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const digest = (s) => sha256(Buffer.from(s));

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vibress-release-trust-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDirectory = path.join(dir, "state");
  const distributionDirectory = path.join(dir, "distribution");
  for (const name of [stateDirectory, distributionDirectory]) mkdirSync(name, { mode: 0o700 });
  const root = generateKeyPairSync("ed25519");
  const rootKey = root.publicKey.export({ format: "der", type: "spki" });
  const data = { schemaVersion: 1, repository: "vibress/vibress", sequence: 7,
    issuedAt: "2026-01-01T11:59:00.000Z", expiresAt: "2026-01-01T12:04:00.000Z",
    activeRecordDigest: digest("approval"), ownerKeyDigest: digest("owner"),
    reviewerKeyDigest: digest("reviewer"), revokedKeyDigests: [], revokedRecordDigests: [] };
  const file = (name) => path.join(distributionDirectory, name);
  const write = (name, bytes) => writeFileSync(file(name), bytes, { mode: 0o600 });
  const checkpoint = path.join(stateDirectory, "checkpoint.json");
  const publish = () => {
    const payload = canonicalBytes(data);
    write("snapshot.json", payload);
    write("root.der", rootKey);
    write("snapshot.sig", sign(null, Buffer.concat([Buffer.from("vibress:release-trust:v1\0"), payload]), root.privateKey));
    return { stateDirectory, distributionDirectory, now: NOW,
      trusted: { rootKeyDigest: sha256(rootKey), currentSnapshotDigest: sha256(payload), minimumSequence: 1 } };
  };
  return { data, publish, file, checkpoint, stateDirectory, distributionDirectory };
}

test("explicit bootstrap and idempotent acceptance", (t) => {
  const f = fixture(t);
  const input = f.publish();
  assert.equal(initializeTrustCheckpoint(input).sequence, 7);
  const before = readFileSync(f.checkpoint);
  assert.equal(acceptTrustCheckpoint(input).status, "TRUST_CHECKPOINT_VERIFIED_NOT_AUTHORIZATION");
  assert.deepEqual(readFileSync(f.checkpoint), before);
  assert.throws(() => initializeTrustCheckpoint(input), /already exists/);
});

test("ordinary acceptance never bootstraps missing state", (t) => {
  const f = fixture(t);
  assert.throws(() => acceptTrustCheckpoint(f.publish()), /ENOENT/);
  assert.equal(existsSync(f.checkpoint), false);
});

test("new signed snapshot advances durable sequence", (t) => {
  const f = fixture(t);
  initializeTrustCheckpoint(f.publish());
  f.data.sequence = 8;
  f.data.activeRecordDigest = digest("new");
  assert.equal(acceptTrustCheckpoint(f.publish()).sequence, 8);
  assert.equal(JSON.parse(readFileSync(f.checkpoint)).sequence, 8);
});

test("rollback fails in a separate Node process even with stale external pins", (t) => {
  const f = fixture(t);
  const old = f.publish();
  initializeTrustCheckpoint(old);
  f.data.sequence = 8;
  acceptTrustCheckpoint(f.publish());
  f.data.sequence = 7;
  const stale = f.publish();
  const moduleUrl = new URL("./release-trust-checkpoint.mjs", import.meta.url).href;
  const script = "import { acceptTrustCheckpoint } from " + JSON.stringify(moduleUrl) +
    "; acceptTrustCheckpoint(JSON.parse(process.argv[1]));";
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(stale)], { encoding: "utf8", timeout: 10000 });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /rollback/);
  assert.equal(JSON.parse(readFileSync(f.checkpoint)).sequence, 8);
});

test("same sequence different signed bytes fail", (t) => {
  const f = fixture(t);
  initializeTrustCheckpoint(f.publish());
  f.data.activeRecordDigest = digest("different");
  assert.throws(() => acceptTrustCheckpoint(f.publish()), /equivocation/);
});

test("revocation history cannot shrink", (t) => {
  const f = fixture(t);
  f.data.revokedKeyDigests = [digest("old key")];
  f.data.revokedRecordDigests = [digest("old record")];
  initializeTrustCheckpoint(f.publish());
  f.data.sequence = 8;
  f.data.revokedRecordDigests = [];
  assert.throws(() => acceptTrustCheckpoint(f.publish()), /history regression/);
  f.data.revokedRecordDigests = [digest("old record")];
  f.data.revokedKeyDigests = [];
  assert.throws(() => acceptTrustCheckpoint(f.publish()), /history regression/);
});

test("revoked active record rejected without checkpoint update", (t) => {
  const f = fixture(t);
  initializeTrustCheckpoint(f.publish());
  const before = readFileSync(f.checkpoint);
  f.data.sequence = 8;
  f.data.revokedRecordDigests = [f.data.activeRecordDigest];
  assert.throws(() => acceptTrustCheckpoint(f.publish()), /record revoked/);
  assert.deepEqual(readFileSync(f.checkpoint), before);
});

test("expired snapshot rejected", (t) => {
  const f = fixture(t);
  const input = f.publish();
  initializeTrustCheckpoint(input);
  input.now = Date.parse(f.data.expiresAt);
  assert.throws(() => acceptTrustCheckpoint(input), /expired/);
});

test("mixed distribution generations fail signature verification", (t) => {
  const f = fixture(t);
  initializeTrustCheckpoint(f.publish());
  const oldSig = readFileSync(f.file("snapshot.sig"));
  f.data.sequence = 8;
  const input = f.publish();
  writeFileSync(f.file("snapshot.sig"), oldSig);
  assert.throws(() => acceptTrustCheckpoint(input), /root signature/);
});

test("missing distribution file blocks", (t) => {
  const f = fixture(t);
  const input = f.publish();
  initializeTrustCheckpoint(input);
  rmSync(f.file("snapshot.sig"));
  assert.throws(() => acceptTrustCheckpoint(input), /ENOENT/);
});

test("symlink in distribution rejected", (t) => {
  const f = fixture(t);
  const input = f.publish();
  initializeTrustCheckpoint(input);
  rmSync(f.file("snapshot.json"));
  symlinkSync(f.checkpoint, f.file("snapshot.json"));
  assert.throws(() => acceptTrustCheckpoint(input));
});

test("unsafe file permissions rejected", (t) => {
  const f = fixture(t);
  const input = f.publish();
  initializeTrustCheckpoint(input);
  chmodSync(f.file("snapshot.json"), 0o666);
  assert.throws(() => acceptTrustCheckpoint(input), /Unsafe trust file/);
});

test("corrupt checkpoint blocks without reset", (t) => {
  const f = fixture(t);
  const input = f.publish();
  initializeTrustCheckpoint(input);
  writeFileSync(f.checkpoint, "not json");
  assert.throws(() => acceptTrustCheckpoint(input));
  assert.equal(readFileSync(f.checkpoint, "utf8"), "not json");
});

test("existing lock blocks without deleting it", (t) => {
  const f = fixture(t);
  const input = f.publish();
  initializeTrustCheckpoint(input);
  const lock = path.join(f.stateDirectory, ".checkpoint-lock");
  mkdirSync(lock, { mode: 0o700 });
  assert.throws(() => acceptTrustCheckpoint(input), /EEXIST/);
  assert.equal(existsSync(lock), true);
});

test("root pin change requires explicit recovery policy", (t) => {
  const f = fixture(t);
  const input = f.publish();
  initializeTrustCheckpoint(input);
  input.trusted.rootKeyDigest = digest("different root");
  assert.throws(() => acceptTrustCheckpoint(input), /Root rotation/);
});

test("shared state and distribution rejected", (t) => {
  const f = fixture(t);
  const input = f.publish();
  input.distributionDirectory = f.stateDirectory;
  assert.throws(() => initializeTrustCheckpoint(input), /Separate/);
});
