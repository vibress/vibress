/**
 * Proposed release trust snapshot v1. Verification only; no key provisioning,
 * network distribution, durable rollback state, or production authorization.
 */
import { createPublicKey, verify } from "node:crypto";
import { canonicalBytes, sha256 } from "./verify-detached-release-authority.mjs";
import { rehearseDetachedEvaluation } from "./rehearse-detached-release-evaluation.mjs";

const MAX_BYTES = 64 * 1024;
const MAX_AGE = 5 * 60 * 1000;
const DOMAIN = Buffer.from("vibress:release-trust:v1\0", "utf8");

function require(condition, message) {
  if (!condition) throw new Error(message);
}

function fields(value, names) {
  require(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name)), "Invalid trust snapshot fields");
}

function digest(value) {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

function sequence(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function time(value) {
  require(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value), "Invalid trust timestamp");
  const parsed = Date.parse(value);
  require(Number.isFinite(parsed) && new Date(parsed).toISOString() === value, "Invalid trust timestamp");
  return parsed;
}

function denylist(value) {
  require(Array.isArray(value) && value.length <= 256 && value.every(digest), "Invalid revocation list");
  require(value.every((entry, i) => i === 0 || value[i - 1] < entry), "Revocation list must be unique and sorted");
}

export function verifyReleaseTrustSnapshot({ payload, rootKey, signature, trusted, now }) {
  fields(trusted, ["rootKeyDigest", "currentSnapshotDigest", "minimumSequence"]);
  require(Number.isSafeInteger(now), "Trusted clock required");
  require(digest(trusted.rootKeyDigest) && digest(trusted.currentSnapshotDigest) &&
    sequence(trusted.minimumSequence), "Invalid external trust policy");
  require(Buffer.isBuffer(payload) && payload.length > 0 && payload.length <= MAX_BYTES, "Invalid trust snapshot size");
  const bytes = Buffer.from(payload);
  require(sha256(bytes) === trusted.currentSnapshotDigest, "Snapshot is not the current trusted snapshot");
  require(Buffer.isBuffer(rootKey) && rootKey.length <= 128 && sha256(rootKey) === trusted.rootKeyDigest, "Untrusted root key");
  const key = createPublicKey({ key: rootKey, format: "der", type: "spki" });
  require(key.asymmetricKeyType === "ed25519" && key.export({ format: "der", type: "spki" }).equals(rootKey), "Invalid root key encoding");
  require(Buffer.isBuffer(signature) && signature.length === 64 &&
    verify(null, Buffer.concat([DOMAIN, bytes]), key, signature), "Invalid root signature");
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  fields(data, ["schemaVersion", "repository", "sequence", "issuedAt", "expiresAt",
    "activeRecordDigest", "ownerKeyDigest", "reviewerKeyDigest", "revokedKeyDigests", "revokedRecordDigests"]);
  require(data.schemaVersion === 1 && data.repository === "vibress/vibress", "Wrong trust scope");
  require(sequence(data.sequence) && data.sequence >= trusted.minimumSequence, "Trust snapshot rollback");
  const issued = time(data.issuedAt);
  const expires = time(data.expiresAt);
  require(issued <= now && now < expires && expires > issued &&
    expires - issued <= MAX_AGE, "Trust snapshot expired, future or overlong");
  require([data.activeRecordDigest, data.ownerKeyDigest, data.reviewerKeyDigest].every(digest), "Invalid active trust pins");
  require(new Set([trusted.rootKeyDigest, data.ownerKeyDigest, data.reviewerKeyDigest]).size === 3, "Distinct trust roles required");
  denylist(data.revokedKeyDigests);
  denylist(data.revokedRecordDigests);
  require(![trusted.rootKeyDigest, data.ownerKeyDigest, data.reviewerKeyDigest].some(
    (pin) => data.revokedKeyDigests.includes(pin)), "Active signing key revoked");
  require(!data.revokedRecordDigests.includes(data.activeRecordDigest), "Active authority record revoked");
  require(canonicalBytes(data).equals(bytes), "Noncanonical trust snapshot");
  return Object.freeze({
    status: "TRUST_SNAPSHOT_VERIFIED_NOT_AUTHORIZATION",
    sequence: data.sequence, snapshotDigest: trusted.currentSnapshotDigest,
    recordDigest: data.activeRecordDigest, ownerKeyDigest: data.ownerKeyDigest,
    reviewerKeyDigest: data.reviewerKeyDigest, expiresAt: data.expiresAt,
  });
}

/**
 * Proposed integration, not an admission API. The external pins and clock
 * must come from a fresh authenticated operator source. The test context
 * is not evidence of the actual checkout.
 */
export function rehearseCurrentTrustEvaluation({ snapshot, authority, expected, context, now }) {
  fields(expected, ["revision", "tree", "version", "promotionPlan", "supplyChainEvidence"]);
  require(authority && !Object.hasOwn(authority, "trusted") && !Object.hasOwn(authority, "now"),
    "Authority cannot supply trust pins or clock");
  require(snapshot && !Object.hasOwn(snapshot, "now"), "Snapshot cannot supply clock");
  const trust = verifyReleaseTrustSnapshot({ ...snapshot, now });
  const result = rehearseDetachedEvaluation({
    ...authority, now,
    trusted: {
      ...expected, recordDigest: trust.recordDigest, ownerKeyDigest: trust.ownerKeyDigest,
      reviewerKeyDigest: trust.reviewerKeyDigest,
    },
  }, context);
  return { ...result, trustSnapshotDigest: trust.snapshotDigest, trustSequence: trust.sequence };
}
