/**
 * Proposed detached release-authority v1 verification contract.
 *
 * NOT wired into the canonical evaluator or any publisher. The trust pin,
 * current record digest, and clock must originate from an independently
 * authenticated operator policy, not the downloaded record or PR inputs.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { DECISION_IDS, STANDARD_IDS, GATE_EPICS } from "./evaluate-release-gates.mjs";

const MAX_RECORD_BYTES = 128 * 1024;
const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DOMAIN = "vibress:release-authority:v1:";

function require(condition, message) {
  if (!condition) throw new Error(message);
}

function exactFields(value, fields) {
  require(value !== null && typeof value === "object" && !Array.isArray(value), "Expected record object");
  require(Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field)), "Unexpected or missing record fields");
}

export function sha256(bytes) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function isDigest(value) {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

// This is a narrowly defined v1 serialization, not a claim of RFC 8785
// compatibility. Accepted payload fields are fixed ASCII strings/objects and
// the integer schemaVersion. Require exact canonical bytes to reject duplicate
// keys, alternate encodings and trailing bytes.
export function canonicalBytes(value) {
  const sorted = (item) => {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, sorted(item[key])]));
    }
    return item;
  };
  return Buffer.from(JSON.stringify(sorted(value)), "utf8");
}

function isoTime(value) {
  require(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value), "Invalid UTC timestamp");
  const time = Date.parse(value);
  require(Number.isFinite(time) && new Date(time).toISOString() === value, "Invalid UTC timestamp");
  return time;
}

function checkRecord(record, revision, field, status) {
  exactFields(record, ["candidateSha", field, "evidenceDigest"]);
  require(record.candidateSha === revision && record[field] === status &&
    isDigest(record.evidenceDigest), "Invalid or non-affirmative candidate decision");
}

function checkRecords(records, revision) {
  exactFields(records, ["decisions", "standards", "gates", "independentReview",
    "mergeAuthorization", "productionAuthorization", "riskAcceptance"]);
  for (const [group, ids] of [
    ["decisions", DECISION_IDS], ["standards", STANDARD_IDS], ["gates", Object.keys(GATE_EPICS)],
  ]) {
    exactFields(records[group], ids);
    for (const id of ids) checkRecord(records[group][id], revision, "status", "APPROVED");
  }
  checkRecord(records.independentReview, revision, "verdict", "ACCEPT");
  checkRecord(records.mergeAuthorization, revision, "status", "AUTHORIZED");
  checkRecord(records.productionAuthorization, revision, "status", "AUTHORIZED");
  require(records.riskAcceptance === "RISK_ACCEPTANCE_NONE", "Risk exceptions not supported by v1");
}

function checkSignature(payload, publicKeyDer, signature, expectedKeyDigest, role) {
  require(Buffer.isBuffer(publicKeyDer) && publicKeyDer.length <= 128, "Invalid public key encoding");
  require(isDigest(expectedKeyDigest) && sha256(publicKeyDer) === expectedKeyDigest, "Untrusted " + role + " key");
  const key = createPublicKey({ key: publicKeyDer, format: "der", type: "spki" });
  require(key.asymmetricKeyType === "ed25519" && key.export({ format: "der", type: "spki" }).equals(publicKeyDer), "Expected canonical Ed25519 public key");
  require(Buffer.isBuffer(signature) && signature.length === 64, "Invalid signature encoding");
  const message = Buffer.concat([Buffer.from(DOMAIN + role + "\0", "utf8"), payload]);
  require(verify(null, message, key, signature), "Invalid " + role + " signature");
}

export function verifyDetachedAuthority({ payload, ownerKey, ownerSignature,
  reviewerKey, reviewerSignature, trusted, now = Date.now() }) {
  require(Buffer.isBuffer(payload) && payload.length > 0 && payload.length <= MAX_RECORD_BYTES, "Invalid record size");
  exactFields(trusted, ["recordDigest", "ownerKeyDigest", "reviewerKeyDigest", "revision",
    "tree", "version", "promotionPlan", "supplyChainEvidence"]);
  require(isDigest(trusted.recordDigest) && sha256(payload) === trusted.recordDigest, "Not the currently trusted record");
  require(trusted.ownerKeyDigest !== trusted.reviewerKeyDigest, "Independent keys required");
  // Verify exact signed bytes before parsing untrusted JSON.
  checkSignature(payload, ownerKey, ownerSignature, trusted.ownerKeyDigest, "owner");
  checkSignature(payload, reviewerKey, reviewerSignature, trusted.reviewerKeyDigest, "reviewer");

  const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  exactFields(record, ["schemaVersion", "repository", "revision", "tree", "version",
    "promotionPlan", "supplyChainEvidence", "issuedAt", "expiresAt", "authorityRecords"]);
  require(record.schemaVersion === 1 && record.repository === "vibress/vibress", "Wrong authority schema or repository");
  for (const field of ["revision", "tree"]) {
    require(typeof record[field] === "string" && /^[0-9a-f]{40}$/.test(record[field]) &&
      record[field] === trusted[field], "Candidate " + field + " mismatch");
  }
  require(typeof record.version === "string" && /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(record.version) &&
    record.version.length <= 127 && record.version === trusted.version, "Version mismatch");
  for (const field of ["promotionPlan", "supplyChainEvidence"]) {
    require(isDigest(record[field]) && record[field] === trusted[field], "Artifact " + field + " mismatch");
  }
  const issued = isoTime(record.issuedAt);
  const expires = isoTime(record.expiresAt);
  require(Number.isSafeInteger(now) && issued <= now && now < expires &&
    expires > issued && expires - issued <= MAX_LIFETIME_MS, "Record not current or lifetime exceeds policy");
  checkRecords(record.authorityRecords, record.revision);
  require(canonicalBytes(record).equals(payload), "Noncanonical or ambiguous record encoding");
  // Never return GO, mutate records, or invoke the canonical release evaluator.
  return Object.freeze({
    status: "DETACHED_EVIDENCE_VERIFIED_NOT_AUTHORIZATION",
    recordDigest: trusted.recordDigest,
    revision: record.revision,
    tree: record.tree,
    version: record.version,
    promotionPlan: record.promotionPlan,
    supplyChainEvidence: record.supplyChainEvidence,
    expiresAt: record.expiresAt,
  });
}
