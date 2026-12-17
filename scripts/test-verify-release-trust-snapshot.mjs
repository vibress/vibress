import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { canonicalBytes, sha256 } from "./verify-detached-release-authority.mjs";
import { verifyReleaseTrustSnapshot, rehearseCurrentTrustEvaluation } from "./verify-release-trust-snapshot.mjs";
import { DECISION_IDS, STANDARD_IDS, GATE_EPICS } from "./evaluate-release-gates.mjs";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const hash = (v) => sha256(Buffer.from(v));
const key = () => generateKeyPairSync("ed25519");
const der = (k) => k.publicKey.export({ format: "der", type: "spki" });

function fixture() {
  const root = key(), owner = key(), reviewer = key();
  const rootKey = der(root);
  const expected = { revision: "a".repeat(40), tree: "b".repeat(40), version: "1.2.0",
    promotionPlan: hash("plan"), supplyChainEvidence: hash("evidence") };
  const approval = (field = "status", status = "APPROVED") => ({
    candidateSha: expected.revision, [field]: status, evidenceDigest: hash("fixture"),
  });
  const group = (ids) => Object.fromEntries(ids.map((id) => [id, approval()]));
  const payload = canonicalBytes({
    schemaVersion: 1, repository: "vibress/vibress", ...expected,
    issuedAt: "2026-01-01T11:00:00.000Z", expiresAt: "2026-01-01T13:00:00.000Z",
    authorityRecords: { decisions: group(DECISION_IDS), standards: group(STANDARD_IDS),
      gates: group(Object.keys(GATE_EPICS)), independentReview: approval("verdict", "ACCEPT"),
      mergeAuthorization: approval("status", "AUTHORIZED"), productionAuthorization: approval("status", "AUTHORIZED"),
      riskAcceptance: "RISK_ACCEPTANCE_NONE" },
  });
  const msg = (role) => Buffer.concat([Buffer.from("vibress:release-authority:v1:" + role + "\0"), payload]);
  const authority = { payload, ownerKey: der(owner), reviewerKey: der(reviewer),
    ownerSignature: sign(null, msg("owner"), owner.privateKey), reviewerSignature: sign(null, msg("reviewer"), reviewer.privateKey) };
  const data = { schemaVersion: 1, repository: "vibress/vibress", sequence: 7,
    issuedAt: "2026-01-01T11:59:00.000Z", expiresAt: "2026-01-01T12:04:00.000Z",
    activeRecordDigest: sha256(payload), ownerKeyDigest: sha256(authority.ownerKey),
    reviewerKeyDigest: sha256(authority.reviewerKey), revokedKeyDigests: [], revokedRecordDigests: [] };
  const signed = (bytes = canonicalBytes(data)) => ({
    payload: bytes, rootKey, signature: sign(null, Buffer.concat([Buffer.from("vibress:release-trust:v1\0"), bytes]), root.privateKey),
    trusted: { rootKeyDigest: sha256(rootKey), currentSnapshotDigest: sha256(bytes), minimumSequence: 7 },
  });
  const context = { candidate: { sha: expected.revision, tree: expected.tree, dirty: false },
    epics: [], ledgerErrors: [], evidence: { sourceExists: () => false, reviewApplies: () => false } };
  return { data, signed, authority, expected, context };
}

test("valid signed trust snapshot returns no authorization", () => {
  const result = verifyReleaseTrustSnapshot({ ...fixture().signed(), now: NOW });
  assert.equal(result.status, "TRUST_SNAPSHOT_VERIFIED_NOT_AUTHORIZATION");
  assert.equal(result.sequence, 7);
  assert.equal(Object.isFrozen(result), true);
});

for (const [name, mutate, error] of [
  ["rollback", (v) => { v.sequence = 6; }, /rollback/],
  ["wrong repository", (v) => { v.repository = "other/vibress"; }, /scope/],
  ["expired", (v) => { v.expiresAt = "2026-01-01T12:00:00.000Z"; }, /expired/],
  ["future", (v) => { v.issuedAt = "2026-01-01T12:01:00.000Z"; }, /future/],
  ["overlong", (v) => { v.expiresAt = "2026-01-01T12:05:00.000Z"; }, /overlong/],
  ["revoked owner", (v) => { v.revokedKeyDigests = [v.ownerKeyDigest]; }, /key revoked/],
  ["revoked reviewer", (v) => { v.revokedKeyDigests = [v.reviewerKeyDigest]; }, /key revoked/],
  ["revoked record", (v) => { v.revokedRecordDigests = [v.activeRecordDigest]; }, /record revoked/],
  ["same role key", (v) => { v.reviewerKeyDigest = v.ownerKeyDigest; }, /Distinct/],
  ["duplicate revocations", (v) => { v.revokedKeyDigests = [hash("x"), hash("x")]; }, /unique/],
  ["unknown field", (v) => { v.approved = true; }, /fields/],
]) {
  test("reject " + name, () => {
    const f = fixture();
    mutate(f.data);
    assert.throws(() => verifyReleaseTrustSnapshot({ ...f.signed(), now: NOW }), error);
  });
}

test("reject substituted root key", () => {
  const input = fixture().signed();
  input.rootKey = der(key());
  assert.throws(() => verifyReleaseTrustSnapshot({ ...input, now: NOW }), /Untrusted root/);
});

test("reject altered signature", () => {
  const input = fixture().signed();
  input.signature[0] ^= 1;
  assert.throws(() => verifyReleaseTrustSnapshot({ ...input, now: NOW }), /root signature/);
});

test("reject stale snapshot pin", () => {
  const input = fixture().signed();
  input.trusted.currentSnapshotDigest = hash("new snapshot");
  assert.throws(() => verifyReleaseTrustSnapshot({ ...input, now: NOW }), /current trusted/);
});

test("require trusted time", () => {
  assert.throws(() => verifyReleaseTrustSnapshot(fixture().signed()), /clock/);
});

test("reject signed noncanonical bytes", () => {
  const f = fixture();
  assert.throws(() => verifyReleaseTrustSnapshot({ ...f.signed(Buffer.concat([canonicalBytes(f.data), Buffer.from(" ")])), now: NOW }), /Noncanonical/);
});

function rehearse(f) {
  return rehearseCurrentTrustEvaluation({ snapshot: f.signed(), authority: f.authority,
    expected: f.expected, context: f.context, now: NOW });
}

test("verified trust integrates with evaluator but cannot override missing Epics", () => {
  const result = rehearse(fixture());
  assert.equal(result.status, "REHEARSAL_ONLY_NOT_AUTHORIZATION");
  assert.equal(result.canonicalGateConditionsSatisfied, false);
  assert.equal(result.trustSequence, 7);
});

test("revoked record blocks before evaluation", () => {
  const f = fixture();
  f.data.revokedRecordDigests = [f.data.activeRecordDigest];
  assert.throws(() => rehearse(f), /record revoked/);
});

test("rotated owner pin rejects old signature", () => {
  const f = fixture();
  f.data.ownerKeyDigest = sha256(der(key()));
  assert.throws(() => rehearse(f), /Untrusted owner/);
});

test("new active record pin rejects old authority bytes", () => {
  const f = fixture();
  f.data.activeRecordDigest = hash("new approval");
  assert.throws(() => rehearse(f), /currently trusted record/);
});

test("authority cannot inject its own trust", () => {
  const f = fixture();
  f.authority.trusted = {};
  assert.throws(() => rehearse(f), /cannot supply/);
});
