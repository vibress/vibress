import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { DECISION_IDS, STANDARD_IDS, GATE_EPICS, evaluateEvidence, ownerRequirements } from "./evaluate-release-gates.mjs";
import { RELEASE_SCOPES, REQUIRED_ARTIFACTS, verifyReleaseAuthority } from "./lib/release-authority.mjs";
import { canonicalBytes, sha256 } from "./verify-detached-release-authority.mjs";
import { rehearseDetachedEvaluation } from "./rehearse-detached-release-evaluation.mjs";

const REV = "a".repeat(40);
const TREE = "b".repeat(40);
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const digest = (text) => sha256(Buffer.from(text));
const hexSha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function buildCanonicalScopeAuthorities(candidate) {
  const owner = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const builder = generateKeyPairSync("ed25519");
  const spkiPem = (key) => key.publicKey.export({ format: "pem", type: "spki" });

  const blobs = new Map();
  const addBlob = (obj) => {
    const buf = Buffer.from(JSON.stringify(obj));
    const hash = hexSha256(buf);
    blobs.set(hash, buf);
    return hash;
  };

  const configHash = addBlob({
    version: 1,
    defaults: { visualBuilder: false, m04Batch03: false, delta08: false, p07RcC: false },
    backupErasureClaim: "NOT_CLAIMED",
    publicNpmPublication: false,
  });
  const reviewReportHash = addBlob({ report: "synthetic-review" });
  const verifyReportHash = addBlob({ report: "synthetic-verify" });
  const artifacts = Object.fromEntries(REQUIRED_ARTIFACTS.map((name) => [name, addBlob({ artifact: name })]));
  const sboms = Object.fromEntries(
    REQUIRED_ARTIFACTS.map((name) => [
      name,
      addBlob({
        spdxVersion: "SPDX-2.3",
        dataLicense: "CC0-1.0",
        SPDXID: "SPDXRef-DOCUMENT",
        documentNamespace: `https://example.invalid/spdx/${name}`,
        documentDescribes: [`SPDXRef-${name}`],
        packages: [{ name, SPDXID: `SPDXRef-${name}`, checksums: [{ algorithm: "SHA256", checksumValue: artifacts[name] }] }],
      }),
    ]),
  );
  const provenanceHash = addBlob({
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v1",
    subject: REQUIRED_ARTIFACTS.map((name) => ({ name, digest: { sha256: artifacts[name] } })),
    predicate: {
      buildDefinition: {
        buildType: "https://github.com/vibress/vibress/build/production/v1",
        externalParameters: { configurationSha256: configHash },
        resolvedDependencies: [{ uri: "git+https://github.com/vibress/vibress", digest: { gitCommit: REV, gitTree: TREE } }],
      },
      runDetails: {
        builder: { id: "builder-1" },
        metadata: { invocationId: "run-12345678" },
      },
    },
  });

  const signAuth = (payloadObj, key) => {
    const payloadBuf = Buffer.from(JSON.stringify(payloadObj));
    const sig = sign(null, Buffer.concat([Buffer.from("vibress:detached-release-authority:v1\0"), payloadBuf]), key.privateKey);
    return { payload: payloadBuf.toString("base64"), signature: sig.toString("base64") };
  };

  const issuedAt = new Date(Date.now() - 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const bundles = {};
  const current = {};
  for (const scope of Object.keys(RELEASE_SCOPES)) {
    const manifest = {
      version: 2,
      scope,
      source: { sha: REV, tree: TREE },
      issuedAt,
      expiresAt,
      artifacts,
      evidence: { independentReview: reviewReportHash, verificationReport: verifyReportHash },
      configurationSha256: configHash,
      provenance: provenanceHash,
      sboms,
    };
    const manifestSha256 = hexSha256(Buffer.from(JSON.stringify(manifest)));
    const reqs = ownerRequirements(scope);
    const bundle = {
      manifest,
      owner: signAuth({ kind: "PROJECT_OWNER", signer: "owner-1", manifestSha256, records: Object.entries(reqs).map(([id, outcome]) => ({ id, outcome })) }, owner),
      reviewer: signAuth({ kind: "AGENT_06", signer: "reviewer-1", manifestSha256, verdict: "ACCEPT", session: "session-12345678", reportSha256: reviewReportHash }, reviewer),
      build: signAuth({ kind: "RELEASE_BUILD", signer: "builder-1", manifestSha256, run: "run-12345678", result: "VERIFIED" }, builder),
    };
    bundles[scope] = bundle;
    current[scope] = hexSha256(Buffer.from(JSON.stringify(bundle)));
  }

  const trust = {
    owner: { id: "owner-1", publicKey: spkiPem(owner) },
    reviewer: { id: "reviewer-1", publicKey: spkiPem(reviewer) },
    builder: { id: "builder-1", publicKey: spkiPem(builder) },
    current,
  };

  const scopeAuthorities = {};
  for (const scope of Object.keys(RELEASE_SCOPES)) {
    scopeAuthorities[scope] = verifyReleaseAuthority({
      bundle: bundles[scope],
      trust,
      candidate,
      scope,
      verifyBlob: (h) => blobs.has(h),
      readEvidenceBlob: (h) => blobs.get(h),
      allowedOwnerRecords: ownerRequirements(scope),
    });
  }
  return scopeAuthorities;
}

// Deliberately synthetic ledger, evidence and signatures. Never production approvals.
function fixture() {
  const owner = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const ownerKey = owner.publicKey.export({ format: "der", type: "spki" });
  const reviewerKey = reviewer.publicKey.export({ format: "der", type: "spki" });
  const approval = (field = "status", value = "APPROVED") => ({
    candidateSha: REV, [field]: value, evidenceDigest: digest("synthetic evidence"),
  });
  const group = (ids) => Object.fromEntries(ids.map((id) => [id, approval()]));
  const record = {
    schemaVersion: 1, repository: "vibress/vibress", revision: REV, tree: TREE,
    version: "1.2.0", promotionPlan: digest("fixture plan"), supplyChainEvidence: digest("fixture sboms"),
    issuedAt: "2026-01-01T11:00:00.000Z", expiresAt: "2026-01-01T13:00:00.000Z",
    authorityRecords: {
      decisions: group(DECISION_IDS), standards: group(STANDARD_IDS),
      gates: group(Object.keys(GATE_EPICS)), independentReview: approval("verdict", "ACCEPT"),
      mergeAuthorization: approval("status", "AUTHORIZED"),
      productionAuthorization: approval("status", "AUTHORIZED"), riskAcceptance: "RISK_ACCEPTANCE_NONE",
    },
  };
  const epics = [...new Set([...Object.values(GATE_EPICS).flat(), "M09-E00", "M10-E00", "M11-E00", "M12-E00"])].map((id) => ({
    id, milestone: id.slice(0, 3), executionStatus: "FORMALLY_CLOSED", scope: "FULL",
    formallyClosed: true, blockers: [], implementation: { codeSha: REV },
    independentReview: { reviewedSha: REV, verdict: "ACCEPT", url: "https://example.invalid/review" },
    evidence: { sourcePaths: ["fixture.ts"], testNames: ["fixture"], ciRunUrls: ["https://example.invalid/ci"] },
  }));
  const context = {
    epics, candidate: { sha: REV, tree: TREE, dirty: false }, ledgerErrors: [],
    evidence: { sourceExists: () => true, reviewApplies: () => true },
    governanceRecorded: true, decisionRegisterCandidate: REV,
  };
  const scopeAuthorities = buildCanonicalScopeAuthorities(context.candidate);
  const signed = () => {
    const payload = canonicalBytes(record);
    const message = (role) => Buffer.concat([Buffer.from("vibress:release-authority:v1:" + role + "\0"), payload]);
    return {
      payload, ownerKey, reviewerKey, ownerSignature: sign(null, message("owner"), owner.privateKey),
      reviewerSignature: sign(null, message("reviewer"), reviewer.privateKey),
      trusted: { recordDigest: sha256(payload), ownerKeyDigest: sha256(ownerKey),
        reviewerKeyDigest: sha256(reviewerKey), revision: REV, tree: TREE, version: record.version,
        promotionPlan: record.promotionPlan, supplyChainEvidence: record.supplyChainEvidence },
      now: NOW,
      scopeAuthorities,
    };
  };
  return { record, context, signed, scopeAuthorities };
}

test("positive fixture uses real signatures and canonical evaluation without authorizing", () => {
  const { context, signed, scopeAuthorities } = fixture();
  const expected = evaluateEvidence({ ...context, authorityRecords: scopeAuthorities });
  assert.equal(expected.finalPosture, "GO");
  const result = rehearseDetachedEvaluation(signed(), context);
  assert.equal(result.status, "REHEARSAL_ONLY_NOT_AUTHORIZATION");
  assert.equal(result.canonicalGateConditionsSatisfied, true);
  assert.deepEqual(result.blockingGates, []);
  for (const field of ["finalPosture", "authorizationStatus", "authorityRecords", "authorizationStages"]) {
    assert.equal(Object.hasOwn(result, field), false);
  }
});

test("signed approvals cannot override a blocked epic", () => {
  const { context, signed } = fixture();
  context.epics.find((epic) => epic.id === "M02-E06").executionStatus = "BLOCKED";
  const result = rehearseDetachedEvaluation(signed(), context);
  assert.equal(result.canonicalGateConditionsSatisfied, false);
  assert.ok(result.blockingGates.some((gate) => gate.id === "A3_SECURITY_ASVS" && gate.status === "CONTRADICTORY_EVIDENCE"));
});

test("missing epic remains a blocker", () => {
  const { context, signed } = fixture();
  context.epics = context.epics.filter((epic) => epic.id !== "M08-E01");
  assert.equal(rehearseDetachedEvaluation(signed(), context).canonicalGateConditionsSatisfied, false);
});

test("stale review cannot be approved by a signed record", () => {
  const { context, signed } = fixture();
  context.evidence.reviewApplies = () => false;
  const result = rehearseDetachedEvaluation(signed(), context);
  assert.equal(result.canonicalGateConditionsSatisfied, false);
  assert.ok(result.blockingGates.length > 0);
});

test("missing source remains a blocker", () => {
  const { context, signed } = fixture();
  context.evidence.sourceExists = () => false;
  assert.equal(rehearseDetachedEvaluation(signed(), context).canonicalGateConditionsSatisfied, false);
});

test("ledger errors remain a blocker", () => {
  const { context, signed } = fixture();
  context.ledgerErrors = ["duplicate epic"];
  const result = rehearseDetachedEvaluation(signed(), context);
  assert.equal(result.canonicalGateConditionsSatisfied, false);
  assert.equal(result.ledgerErrorCount, 1);
});

test("dirty checkout rejected", () => {
  const { context, signed } = fixture();
  context.candidate.dirty = true;
  assert.throws(() => rehearseDetachedEvaluation(signed(), context), /Clean frozen candidate/);
});

test("unknown checkout cleanliness rejected", () => {
  const { context, signed } = fixture();
  delete context.candidate.dirty;
  assert.throws(() => rehearseDetachedEvaluation(signed(), context), /Clean frozen candidate/);
});

test("wrong evaluation candidate sha rejected", () => {
  const { context, signed } = fixture();
  context.candidate.sha = "c".repeat(40);
  assert.throws(() => rehearseDetachedEvaluation(signed(), context), /evaluation candidate/);
});

test("wrong evaluation candidate tree rejected", () => {
  const { context, signed } = fixture();
  context.candidate.tree = "d".repeat(40);
  assert.throws(() => rehearseDetachedEvaluation(signed(), context), /evaluation candidate/);
});

test("caller-supplied authority records cannot replace signed records", () => {
  const { context, signed } = fixture();
  context.authorityRecords = {};
  assert.throws(() => rehearseDetachedEvaluation(signed(), context), /Caller authority records/);
});

test("forged verification status cannot replace signed bytes", () => {
  const { context, signed } = fixture();
  const s = signed();
  delete s.payload;
  s.verified = true;
  assert.throws(() => rehearseDetachedEvaluation(s, context), /Invalid detached payload/);
});

test("invalid signature stops before consulting evidence", () => {
  const { context, signed } = fixture();
  const s = signed();
  s.ownerSignature = Buffer.alloc(64);
  context.evidence.sourceExists = () => {
    throw new Error("should not run");
  };
  assert.throws(() => rehearseDetachedEvaluation(s, context), /Invalid owner signature/);
});

test("expired record cannot reach evaluation", () => {
  const { context, signed } = fixture();
  const s = signed();
  s.now = Date.parse("2026-01-01T14:00:00.000Z");
  assert.throws(() => rehearseDetachedEvaluation(s, context), /Record not current/);
});

test("replaced current record pin rejected", () => {
  const { context, signed } = fixture();
  const s = signed();
  s.trusted.recordDigest = digest("other");
  assert.throws(() => rehearseDetachedEvaluation(s, context), /Not the currently trusted record/);
});

test("scope gaps are reported even when canonical gate conditions pass", () => {
  const { context, signed } = fixture();
  context.epics.push({
    id: "M09-E01", milestone: "M09", executionStatus: "IN_PROGRESS", scope: "FULL",
    formallyClosed: false, blockers: ["pending"], implementation: { codeSha: REV },
    independentReview: null, evidence: { sourcePaths: [], testNames: [], ciRunUrls: [] },
  });
  const result = rehearseDetachedEvaluation(signed(), context);
  assert.equal(result.canonicalGateConditionsSatisfied, false);
  assert.equal(result.formalEpicClosurePending, true);
  assert.ok(result.incompleteScopes.includes("2_visual_builder_ai_m09_m10"));
});
