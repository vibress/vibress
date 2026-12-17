import { createHash, createPublicKey, verify } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

export const RELEASE_SCOPES = Object.freeze({
  "1_core_cms_framework_ga_m00_m08": [0, 8],
  "2_visual_builder_ai_m09_m10": [9, 10],
  "3_optional_cloud_marketplace_m11_m12": [11, 12],
  "4_complete_universal_platform_m00_m12": [0, 12],
});
export const COMPLETE_SCOPE = "4_complete_universal_platform_m00_m12";
export const REQUIRED_ARTIFACTS = Object.freeze(["api", "worker", "web", "admin", "portal", "gateway", "sdk-pack"]);
const sha256 = /^[0-9a-f]{64}$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signatureDomain = "vibress:detached-release-authority:v1\0";
const verified = new WeakSet();
// Bind future proofs to the canonical source, without changing or granting any trust pins.
const repositoryUri = "git+https://github.com/vibress/vibress";
const productionBuildType = "https://github.com/vibress/vibress/build/production/v1";
const provenanceType = "https://slsa.dev/provenance/v1";
const maxMetadata = 16 * 1024 * 1024;

function ensure(ok, status = "INVALID_AUTHORITY_RECORD") {
  if (!ok) throw new Error(status);
}

function exact(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

// One unambiguous serialization: duplicate keys, mixed encodings and alternative
// JSON spellings cannot be interpreted differently by the signers and evaluator.
function parseCanonical(bytes) {
  const result = JSON.parse(bytes.toString("utf8"));
  ensure(Buffer.from(JSON.stringify(result), "utf8").equals(bytes));
  return result;
}

function readEnvelope(envelope, key) {
  ensure(exact(envelope, ["payload", "signature"]));
  const decode = (value) => {
    ensure(typeof value === "string" && value.length <= 262144);
    const bytes = Buffer.from(value, "base64");
    ensure(bytes.toString("base64") === value);
    return bytes;
  };
  const payload = decode(envelope.payload);
  const signature = decode(envelope.signature);
  ensure(signature.length === 64 && verify(null, Buffer.concat([Buffer.from(signatureDomain), payload]), key, signature), "INVALID_AUTHORITY_SIGNATURE");
  return parseCanonical(payload);
}

function pinsFor(trust) {
  ensure(exact(trust, ["owner", "reviewer", "builder", "current"]), "INVALID_TRUST_ROOTS");
  const pins = Object.fromEntries(["owner", "reviewer", "builder"].map((role) => {
    const pin = trust[role];
    ensure(exact(pin, ["id", "publicKey"]) && typeof pin.id === "string" && pin.id.trim().length > 0 &&
      typeof pin.publicKey === "string" && pin.publicKey.startsWith("-----BEGIN PUBLIC KEY-----"), "INVALID_TRUST_ROOTS");
    const key = createPublicKey(pin.publicKey);
    ensure(key.asymmetricKeyType === "ed25519", "INVALID_TRUST_ROOTS");
    return [role, { id: pin.id, key }];
  }));
  const values = Object.values(pins);
  ensure(values.every((pin, index) => values.slice(index + 1).every((other) => pin.id !== other.id && !pin.key.equals(other.key))), "NONINDEPENDENT_TRUST_ROOTS");
  return pins;
}

export function fileDigest(file) {
  const fd = openSync(file, "r");
  try {
    ensure(fstatSync(fd).isFile(), "INVALID_EVIDENCE_BLOB");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let count; (count = readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, count));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function checkBuilderEvidence(manifest, build, pins, readEvidenceBlob) {
  const read = (hash) => {
    const bytes = readEvidenceBlob(hash);
    ensure(Buffer.isBuffer(bytes) && bytes.length <= maxMetadata && digest(bytes) === hash, "UNVERIFIED_BUILDER_EVIDENCE");
    return parseCanonical(bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes);
  };
  const configuration = read(manifest.configurationSha256);
  const holds = configuration?.defaults;
  ensure(configuration?.version === 1 && exact(holds, ["visualBuilder", "m04Batch03", "delta08", "p07RcC"]) &&
    Object.values(holds).every((enabled) => enabled === false) && configuration.backupErasureClaim === "NOT_CLAIMED" &&
    configuration.publicNpmPublication === false, "UNAPPROVED_RELEASE_CONFIGURATION");
  const provenance = read(manifest.provenance);
  const subjects = REQUIRED_ARTIFACTS.map((name) => ({ name, digest: { sha256: manifest.artifacts[name] } }));
  const definition = provenance?.predicate?.buildDefinition;
  const details = provenance?.predicate?.runDetails;
  const sources = Array.isArray(definition?.resolvedDependencies) ? definition.resolvedDependencies.filter((source) => source?.uri === repositoryUri) : [];
  ensure(provenance?._type === "https://in-toto.io/Statement/v1" && provenance.predicateType === provenanceType &&
    Array.isArray(provenance.subject) && provenance.subject.length === subjects.length && subjects.every(({ name, digest: expected }) =>
      provenance.subject.filter((s) => exact(s, ["name", "digest"]) && s.name === name && exact(s.digest, ["sha256"]) && s.digest.sha256 === expected.sha256).length === 1) &&
    definition?.buildType === productionBuildType &&
    definition.externalParameters?.configurationSha256 === manifest.configurationSha256 &&
    sources.length === 1 && sources[0].digest?.gitCommit === manifest.source.sha && sources[0].digest?.gitTree === manifest.source.tree &&
    details?.builder?.id === pins.builder.id && details.metadata?.invocationId === build.run, "INVALID_BUILD_PROVENANCE");
  for (const name of REQUIRED_ARTIFACTS) {
    const sbom = read(manifest.sboms[name]);
    const described = sbom?.documentDescribes;
    const packages = sbom?.packages;
    ensure(sbom?.spdxVersion === "SPDX-2.3" && sbom.dataLicense === "CC0-1.0" && sbom.SPDXID === "SPDXRef-DOCUMENT" &&
      typeof sbom.documentNamespace === "string" && sbom.documentNamespace.startsWith("https://") &&
      Array.isArray(described) && Array.isArray(packages) && packages.filter((pkg) =>
        pkg?.name === name && typeof pkg.SPDXID === "string" && described.filter((id) => id === pkg.SPDXID).length === 1 &&
        packages.filter((other) => other?.SPDXID === pkg.SPDXID).length === 1 && Array.isArray(pkg.checksums) &&
        pkg.checksums.filter((sum) => sum?.algorithm === "SHA256").length === 1 &&
        pkg.checksums.some((sum) => sum?.algorithm === "SHA256" && sum.checksumValue === manifest.artifacts[name])).length === 1,
    "INVALID_ARTIFACT_SBOM");
  }
}

/** All signers authorize the exact same scope, source and verified evidence bytes. */
export function verifyReleaseAuthority({ bundle, trust, candidate, scope, verifyBlob, readEvidenceBlob, allowedOwnerRecords, now = Date.now() }) {
  ensure(Object.hasOwn(RELEASE_SCOPES, scope), "INVALID_RELEASE_SCOPE");
  const pins = pinsFor(trust);
  ensure(!candidate.dirty, "INVALID_OR_UNFROZEN_EVIDENCE");
  ensure(exact(bundle, ["manifest", "owner", "reviewer", "build"]));
  const { manifest } = bundle;
  ensure(exact(manifest, ["version", "scope", "source", "issuedAt", "expiresAt", "artifacts", "evidence", "configurationSha256", "provenance", "sboms"]) && manifest.version === 2);
  ensure(manifest.scope === scope, "INVALID_RELEASE_SCOPE");
  const current = trust.current;
  ensure(current && typeof current === "object" && !Array.isArray(current) && Object.entries(current).every(([key, hash]) =>
    Object.hasOwn(RELEASE_SCOPES, key) && typeof hash === "string" && sha256.test(hash)), "INVALID_TRUST_ROOTS");
  ensure(current[scope] === digest(JSON.stringify(bundle)), "SUPERSEDED_OR_UNPINNED_AUTHORITY");
  ensure(exact(manifest.source, ["sha", "tree"]) && manifest.source.sha === candidate.sha && manifest.source.tree === candidate.tree &&
    [candidate.sha, candidate.tree].every((id) => typeof id === "string" && /^[0-9a-f]{40}$/.test(id)), "STALE_CANDIDATE");
  const parseTime = (value) => {
    const ms = Date.parse(value);
    ensure(Number.isFinite(ms) && new Date(ms).toISOString() === value, "INVALID_AUTHORITY_TIME");
    return ms;
  };
  const issued = parseTime(manifest.issuedAt), expires = parseTime(manifest.expiresAt);
  ensure(issued <= now && now < expires && expires - issued <= 30 * 86400_000, "EXPIRED_OR_FUTURE_AUTHORITY");
  const manifestHash = digest(JSON.stringify(manifest));
  const owner = readEnvelope(bundle.owner, pins.owner.key);
  const reviewer = readEnvelope(bundle.reviewer, pins.reviewer.key);
  const build = readEnvelope(bundle.build, pins.builder.key);
  ensure(exact(build, ["kind", "signer", "manifestSha256", "run", "result"]) && build.kind === "RELEASE_BUILD" &&
    build.signer === pins.builder.id && build.manifestSha256 === manifestHash && build.result === "VERIFIED" &&
    typeof build.run === "string" && build.run.trim().length >= 8, "INVALID_BUILD_ATTESTATION");
  ensure(exact(owner, ["kind", "signer", "manifestSha256", "records"]) && owner.kind === "PROJECT_OWNER" && owner.signer === pins.owner.id && owner.manifestSha256 === manifestHash);
  ensure(exact(reviewer, ["kind", "signer", "manifestSha256", "verdict", "session", "reportSha256"]) && reviewer.kind === "AGENT_06" &&
    reviewer.signer === pins.reviewer.id && reviewer.manifestSha256 === manifestHash &&
    ["ACCEPT", "REJECT", "CONDITIONAL", "ACCEPT_FOR_INTEGRATION_BASELINE"].includes(reviewer.verdict) &&
    typeof reviewer.session === "string" && reviewer.session.trim().length >= 8);
  ensure(Array.isArray(owner.records), "INVALID_OWNER_DECISIONS");
  const ownerRecords = Object.create(null);
  for (const record of owner.records) {
    ensure(exact(record, ["id", "outcome"]) && typeof record.id === "string" && Object.hasOwn(allowedOwnerRecords, record.id) &&
      [allowedOwnerRecords[record.id], "REJECTED"].includes(record.outcome), "INVALID_OWNER_DECISIONS");
    ensure(!Object.hasOwn(ownerRecords, record.id), "CONTRADICTORY_OR_DUPLICATE_OWNER_DECISIONS");
    ownerRecords[record.id] = record.outcome;
  }
  ensure(exact(manifest.artifacts, REQUIRED_ARTIFACTS) && exact(manifest.sboms, REQUIRED_ARTIFACTS) &&
    exact(manifest.evidence, ["independentReview", "verificationReport"]) && reviewer.reportSha256 === manifest.evidence.independentReview &&
    reviewer.reportSha256 !== manifest.evidence.verificationReport, "INVALID_EVIDENCE_MANIFEST");
  const hashes = [...Object.values(manifest.artifacts), ...Object.values(manifest.evidence), manifest.configurationSha256, manifest.provenance, ...Object.values(manifest.sboms)];
  ensure(hashes.every((hash) => typeof hash === "string" && sha256.test(hash)), "INVALID_EVIDENCE_MANIFEST");
  for (const hash of new Set(hashes)) ensure(verifyBlob(hash) === true, "UNVERIFIED_EVIDENCE_BLOB");
  checkBuilderEvidence(manifest, build, pins, readEvidenceBlob);
  const result = Object.freeze({ scope, sha: candidate.sha, tree: candidate.tree, expires, manifestHash, bundleHash: current[scope],
    evidence: Object.freeze({ ...manifest.evidence }), configurationSha256: manifest.configurationSha256, artifacts: Object.freeze({ ...manifest.artifacts }),
    build: Object.freeze({ id: pins.builder.id, run: build.run, provenance: manifest.provenance, sboms: Object.freeze({ ...manifest.sboms }) }), ownerRecords: Object.freeze(ownerRecords),
    reviewer: Object.freeze({ id: pins.reviewer.id, verdict: reviewer.verdict, session: reviewer.session }) });
  verified.add(result);
  return result;
}

export function authorityApplies(authority, scope, candidate) {
  return verified.has(authority) && Date.now() < authority.expires && !candidate.dirty &&
    authority.scope === scope && authority.sha === candidate.sha && authority.tree === candidate.tree;
}

function detached(root, value) {
  ensure(path.isAbsolute(value), "AUTHORITY_PATH_NOT_ABSOLUTE");
  const resolved = realpathSync(value);
  const rel = path.relative(realpathSync(root), resolved);
  ensure(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel), "AUTHORITY_INSIDE_CANDIDATE");
  return resolved;
}

export function loadReleaseAuthority({ root, trustFile, trustSha256, bundleDir, candidate, requirements }) {
  if (!trustFile && !trustSha256 && !bundleDir) return { records: {}, errors: {} };
  const records = {}, errors = {};
  const scopes = Object.keys(RELEASE_SCOPES);
  const knownError = /^[A-Z][A-Z_]+$/;
  const status = (error) => knownError.test(error.message) ? error.message : "INVALID_OR_UNREADABLE_AUTHORITY";
  try {
    ensure(trustFile && bundleDir && sha256.test(trustSha256 ?? ""), "INCOMPLETE_AUTHORITY_INPUTS");
    const trustBytes = readFileSync(detached(root, trustFile));
    ensure(digest(trustBytes) === trustSha256, "INVALID_TRUST_ROOT_DIGEST");
    const trust = JSON.parse(trustBytes.toString("utf8"));
    const directory = detached(root, bundleDir);
    const blobResults = new Map();
    const verifyBlob = (hash) => {
      if (!blobResults.has(hash)) {
        const filename = detached(root, path.join(directory, "blobs", hash));
        blobResults.set(hash, fileDigest(filename) === hash);
      }
      return blobResults.get(hash);
    };
    for (const scope of scopes) {
      try {
        const bundleFile = path.join(directory, `${scope}.json`);
        const bytes = readFileSync(detached(root, bundleFile));
        ensure(bytes.length <= 1024 * 1024, "INVALID_AUTHORITY_RECORD");
        const bundle = parseCanonical(bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes);
        const readEvidenceBlob = (hash) => {
          const fd = openSync(detached(root, path.join(directory, "blobs", hash)), "r");
          try {
            const stat = fstatSync(fd);
            ensure(stat.isFile() && stat.size <= maxMetadata, "INVALID_EVIDENCE_BLOB");
            const bytes = Buffer.alloc(stat.size);
            let offset = 0;
            for (let count; offset < bytes.length && (count = readSync(fd, bytes, offset, bytes.length - offset));) offset += count;
            ensure(offset === bytes.length, "INVALID_EVIDENCE_BLOB");
            return bytes;
          } finally { closeSync(fd); }
        };
        records[scope] = verifyReleaseAuthority({ bundle, trust, candidate, scope, verifyBlob, readEvidenceBlob, allowedOwnerRecords: requirements(scope) });
      } catch (error) {
        errors[scope] = error.code === "ENOENT" ? "MISSING_AUTHORITY_OR_EVIDENCE_FILE" : status(error);
      }
    }
  } catch (error) {
    for (const scope of scopes) errors[scope] = status(error);
  }
  return { records, errors };
}
