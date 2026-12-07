import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { DECISION_IDS, STANDARD_IDS, GATE_EPICS } from "./evaluate-release-gates.mjs";
import { canonicalBytes, sha256, verifyDetachedAuthority } from "./verify-detached-release-authority.mjs";

const REV = "a".repeat(40);
const TREE = "b".repeat(40);
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const digest = (value) => sha256(Buffer.from(value));

// Synthetic positive records and ephemeral keys only. No real approval.
function fixture() {
  const owner = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const approval = (field = "status", value = "APPROVED") => ({
    candidateSha: REV, [field]: value, evidenceDigest: digest("test fixture"),
  });
  const group = (ids) => Object.fromEntries(ids.map((id) => [id, approval()]));
  const record = {
    schemaVersion: 1, repository: "vibress/vibress", revision: REV, tree: TREE,
    version: "1.2.0", promotionPlan: digest("plan"), supplyChainEvidence: digest("sboms"),
    issuedAt: "2026-01-01T11:00:00.000Z", expiresAt: "2026-01-01T13:00:00.000Z",
    authorityRecords: {
      decisions: group(DECISION_IDS), standards: group(STANDARD_IDS),
      gates: group(Object.keys(GATE_EPICS)), independentReview: approval("verdict", "ACCEPT"),
      mergeAuthorization: approval("status", "AUTHORIZED"),
      productionAuthorization: approval("status", "AUTHORIZED"), riskAcceptance: "RISK_ACCEPTANCE_NONE",
    },
  };
  const ownerKey = owner.publicKey.export({ format: "der", type: "spki" });
  const reviewerKey = reviewer.publicKey.export({ format: "der", type: "spki" });
  function signed(payload = canonicalBytes(record)) {
    const message = (role) => Buffer.concat([Buffer.from("vibress:release-authority:v1:" + role + "\0"), payload]);
    return {
      payload, ownerKey, reviewerKey, ownerSignature: sign(null, message("owner"), owner.privateKey),
      reviewerSignature: sign(null, message("reviewer"), reviewer.privateKey),
      trusted: {
        recordDigest: sha256(payload), ownerKeyDigest: sha256(ownerKey), reviewerKeyDigest: sha256(reviewerKey),
        revision: REV, tree: TREE, version: "1.2.0", promotionPlan: digest("plan"),
        supplyChainEvidence: digest("sboms"),
      },
      now: NOW,
    };
  }
  return { record, signed };
}

test("real Ed25519 signatures verify without declaring GO", () => {
  const result = verifyDetachedAuthority(fixture().signed());
  assert.equal(result.status, "DETACHED_EVIDENCE_VERIFIED_NOT_AUTHORIZATION");
  assert.equal(result.revision, REV);
  assert.equal(result.tree, TREE);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.hasOwn(result, "authorityRecords"), false);
});

test("changed payload rejected against the current external pin", () => {
  const input = fixture().signed();
  input.payload = Buffer.concat([input.payload, Buffer.from(" ")]);
  assert.throws(() => verifyDetachedAuthority(input), /currently trusted/);
});

test("attacker changing the payload and hash still needs signatures", () => {
  const input = fixture().signed();
  input.payload = Buffer.concat([input.payload, Buffer.from(" ")]);
  input.trusted.recordDigest = sha256(input.payload);
  assert.throws(() => verifyDetachedAuthority(input), /signature/);
});

test("owner and reviewer keys cannot be the same", () => {
  const input = fixture().signed();
  input.trusted.reviewerKeyDigest = input.trusted.ownerKeyDigest;
  assert.throws(() => verifyDetachedAuthority(input), /Independent keys/);
});

test("untrusted reviewer key rejected", () => {
  const input = fixture().signed();
  input.reviewerKey = fixture().signed().reviewerKey;
  assert.throws(() => verifyDetachedAuthority(input), /Untrusted reviewer/);
});

test("signature role substitution rejected", () => {
  const input = fixture().signed();
  input.reviewerSignature = input.ownerSignature;
  assert.throws(() => verifyDetachedAuthority(input), /reviewer signature/);
});

test("invalid owner signature rejected", () => {
  const input = fixture().signed();
  input.ownerSignature[0] ^= 1;
  assert.throws(() => verifyDetachedAuthority(input), /owner signature/);
});

for (const [field, value] of [
  ["repository", "other/vibress"], ["revision", "c".repeat(40)], ["tree", "c".repeat(40)],
  ["version", "2.0.0"], ["promotionPlan", digest("other plan")],
  ["supplyChainEvidence", digest("other evidence")],
  ["issuedAt", "2026-01-01T12:00:01.000Z"], ["expiresAt", "2026-01-01T12:00:00.000Z"],
  ["schemaVersion", 2],
]) {
  test("reject signed wrong " + field, () => {
    const { record, signed } = fixture();
    record[field] = value;
    assert.throws(() => verifyDetachedAuthority(signed()));
  });
}

test("overlong lifetime rejected", () => {
  const { record, signed } = fixture();
  record.expiresAt = "2026-01-03T00:00:00.000Z";
  assert.throws(() => verifyDetachedAuthority(signed()), /lifetime/);
});

test("missing decision rejected", () => {
  const { record, signed } = fixture();
  delete record.authorityRecords.decisions[DECISION_IDS[0]];
  assert.throws(() => verifyDetachedAuthority(signed()), /fields/);
});

test("stale individual approval rejected", () => {
  const { record, signed } = fixture();
  record.authorityRecords.productionAuthorization.candidateSha = "f".repeat(40);
  assert.throws(() => verifyDetachedAuthority(signed()), /candidate decision/);
});

test("conditional independent review rejected", () => {
  const { record, signed } = fixture();
  record.authorityRecords.independentReview.verdict = "CONDITIONAL";
  assert.throws(() => verifyDetachedAuthority(signed()), /candidate decision/);
});

test("risk override rejected", () => {
  const { record, signed } = fixture();
  record.authorityRecords.riskAcceptance = "ACCEPTED";
  assert.throws(() => verifyDetachedAuthority(signed()), /Risk exceptions/);
});

test("conflicting fields rejected", () => {
  const { record, signed } = fixture();
  record.authorityRecords.productionAuthorization.verdict = "REJECT";
  assert.throws(() => verifyDetachedAuthority(signed()), /fields/);
});

test("duplicate JSON key rejected even if signed", () => {
  const { record, signed } = fixture();
  const duplicate = Buffer.from(canonicalBytes(record).toString().replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'));
  assert.throws(() => verifyDetachedAuthority(signed(duplicate)), /Noncanonical/);
});

test("old signed record rejected by a different current pin", () => {
  const input = fixture().signed();
  input.trusted.recordDigest = digest("replacement");
  assert.throws(() => verifyDetachedAuthority(input), /currently trusted/);
});
