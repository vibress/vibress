#!/usr/bin/env node
/** Authoritative fail-closed release gate & governance evaluator. */
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadRegistry, parseMilestoneDocs, parseWaveDocs, validateLedger } from "./platform/execution/epic-ledger.mjs";
import { authorityApplies, COMPLETE_SCOPE, loadReleaseAuthority, RELEASE_SCOPES } from "./lib/release-authority.mjs";

const execDir = "docs/platform-roadmap/execution/universal-platform-2026-11-21";

export const DECISION_IDS = Object.freeze([
  "DEC-01", "DEC-02", "DEC-03", "DEC-04", "DEC-05", "DEC-06",
  "DEC-07", "DEC-08", "DEC-09", "DEC-10", "DEC-11",
]);

export const STANDARD_IDS = Object.freeze(["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"]);

// Links to existing Epic evidence, not substitute acceptance criteria. A gate
// still needs its own authoritative decision/verification record.
export const GATE_EPICS = Object.freeze({
  A1_ARCHITECTURE: ["M00-E02", "M00-E03", "M01-E07"],
  A2_VERSIONING_R40: ["M00-E08", "M05-E08", "M07-E09"],
  A3_SECURITY_ASVS: ["M02-E06", "M08-E01", "M08-E11"],
  A4_SUPPLY_CHAIN: ["M05-E04", "M08-E05"],
  A5_RELIABILITY_SLO: ["M08-E03", "M08-E04", "M08-E12"],
  A6_CMS_STUDIO_COMPAT: ["M01-E05", "M03-E10", "M07-E07", "M08-E02"],
  A7_OWNERSHIP: ["M00-E11", "M08-E10"],
  A8_FINAL_EVIDENCE: ["M00-E06", "M08-E07", "M08-E08"],
  G0_TOPOLOGY: ["M00-E02", "M01-E07", "M03-E10"],
  G1_SQL_PRIVILEGES: ["M02-E03", "M02-E04", "M02-E05", "M02-E08", "M02-E09", "M02-E10", "M02-E12", "M02-E13", "M08-E11"],
  G1b_INSTALL_BOUNDARY: ["M01-E10", "M02-E14"],
  G2_SCHEMA_ENDPOINTS: ["M03-E06", "M03-E08", "M03-E09", "M04-E05", "M04-E08", "M04-E10"],
  G3_LEGACY_CMS: ["M01-E05", "M03-E10", "M07-E07", "M08-E02"],
  G3b_CLEAN_CRM: ["M07-E04", "M07-E08", "M07-E09", "M07-E10"],
  G4_MODULES_EVENTS: ["M05-E05", "M05-E07", "M05-E09", "M06-E07", "M06-E09", "M06-E10"],
  G5_FULL_DR: ["M08-E04", "M08-E12"],
  G6_RELEASE_METADATA: ["M07-E09", "M08-E05", "M08-E06", "M08-E09"],
  G7_INDEPENDENT_GA: ["M08-E01", "M08-E07", "M08-E08", "M08-E09"],
});

export function inspectEpic(epic, evidence) {
  if (!epic) return { status: "MISSING_EPIC" };
  const review = epic.independentReview;
  const paths = epic.evidence?.sourcePaths ?? [];
  const missingPaths = paths.filter((p) => typeof p !== "string" || !evidence.sourceExists(p));
  const unresolved = epic.blockers ?? [];
  if (["BLOCKED", "IN_PROGRESS", "IMPLEMENTED_PENDING_TESTS"].includes(epic.executionStatus)) {
    return { status: "BLOCKED_OR_PENDING_TESTS", missingPaths, unresolved };
  }
  if (missingPaths.length || paths.length === 0 || !review?.reviewedSha || !evidence.reviewApplies(review.reviewedSha, paths)) {
    return { status: "MISSING_OR_STALE_EVIDENCE", missingPaths, unresolved };
  }
  if (epic.scope !== "FULL" || review.verdict !== "ACCEPT" || unresolved.length || !["INDEPENDENTLY_ACCEPTED", "FORMALLY_CLOSED"].includes(epic.executionStatus)) {
    return { status: "RESTRICTED_OR_CONDITIONAL", unresolved, missingPaths };
  }
  if (review.reviewedSha !== epic.implementation?.codeSha || !review.url || !epic.evidence?.testNames?.length || !epic.evidence?.ciRunUrls?.length) {
    return { status: "MISSING_OR_STALE_EVIDENCE", missingPaths, unresolved };
  }
  return { status: "EPIC_EVIDENCE_PRESENT_NOT_GATE_APPROVAL", missingPaths, unresolved };
}

const READY_EPIC = "EPIC_EVIDENCE_PRESENT_NOT_GATE_APPROVAL";
const INDEPENDENT_GATE = "G7_INDEPENDENT_GA";

export function ownerRequirements(scope) {
  if (!Object.hasOwn(RELEASE_SCOPES, scope)) throw new Error("INVALID_RELEASE_SCOPE");
  const includesCore = RELEASE_SCOPES[scope][0] === 0;
  const approvals = [...STANDARD_IDS, ...(includesCore ? [...DECISION_IDS, ...Object.keys(GATE_EPICS)] : [INDEPENDENT_GATE])];
  const requirements = Object.fromEntries(approvals.map((id) => [id, "APPROVED"]));
  if (includesCore) Object.assign(requirements, {
    "DEC-07/D-01": "APPROVED", "DEC-07/D-02": "APPROVED", "DEC-07/D-03": "KEEP_0061_UNCHANGED",
    "DEC-10": "KEEP_PUBLICATION_UNAUTHORIZED", "DEC-11": "KEEP_DISABLED",
  });
  return { ...requirements, MERGE: "AUTHORIZED", PRODUCTION: "AUTHORIZED" };
}

export function evaluateEvidence({
  epics,
  evidence,
  candidate,
  ledgerErrors = [],
  decisionRegisterCandidate = null,
  governanceRecorded = false,
  authorityRecords = {},
  authorityErrors = {},
  selectedScope = COMPLETE_SCOPE,
}) {
  if (!Object.hasOwn(RELEASE_SCOPES, selectedScope)) throw new Error("INVALID_RELEASE_SCOPE");
  const inspection = new Map(epics.map((epic) => [epic.id, inspectEpic(epic, evidence)]));
  const invalid = candidate.dirty || ledgerErrors.length > 0;
  const scopes = {};
  for (const [id, [start, end]] of Object.entries(RELEASE_SCOPES)) {
    const required = epics.filter((epic) => epic.milestone === epic.id.slice(0, 3) && Number(epic.milestone.slice(1)) >= start && Number(epic.milestone.slice(1)) <= end);
    const pendingEpics = required.filter((epic) => inspection.get(epic.id).status !== READY_EPIC).map((epic) => epic.id);
    const authority = authorityRecords[id];
    const authenticated = !invalid && authorityApplies(authority, id, candidate);
    const authorityStatus = invalid ? "INVALID_OR_UNFROZEN_EVIDENCE" : authenticated ? "VERIFIED" :
      authorityErrors[id] ?? (authority ? "INVALID_AUTHORITY_RECORD" : "MISSING_AUTHORITATIVE_RECORD");
    const requirements = ownerRequirements(id);
    const owner = Object.fromEntries(Object.entries(requirements).map(([key, expected]) => {
      const outcome = authenticated ? authority.ownerRecords[key] : null;
      return [key, { status: outcome ?? (authenticated ? "MISSING_AUTHORITATIVE_RECORD" : authorityStatus), approved: outcome === expected }];
    }));
    const reviewer = authenticated ? authority.reviewer : null;
    const gates = Object.fromEntries(Object.entries(GATE_EPICS).filter(([key]) => Object.hasOwn(requirements, key)).map(([key, ids]) => {
      // The optional scopes use their own acceptance matrix for independent GA;
      // Core's milestone epics are not a substitute for optional product proof.
      const checks = (start === 0 ? ids : required.map((epic) => epic.id)).map((epicId) => ({ epicId, ...(inspection.get(epicId) ?? { status: "MISSING_EPIC" }) }));
      const ready = checks.length > 0 && checks.every((check) => check.status === READY_EPIC);
      const status = invalid ? authorityStatus : owner[key].status === "REJECTED" ? "REJECTED" :
        !ready ? (owner[key].approved ? "CONTRADICTORY_EVIDENCE" : "PENDING_EPIC_EVIDENCE") :
        owner[key].approved ? "APPROVED" : owner[key].status;
      return [key, { status, checks, recordStatus: owner[key].status }];
    }));
    const contradictions = Object.values(gates).some((gate) => gate.status === "CONTRADICTORY_EVIDENCE");
    const mergeRejected = Object.entries(owner).some(([key, record]) => key !== "PRODUCTION" && record.status === "REJECTED");
    const mergeReady = !invalid && governanceRecorded && !contradictions && !mergeRejected &&
      ["ACCEPT", "ACCEPT_FOR_INTEGRATION_BASELINE"].includes(reviewer?.verdict);
    const technical = !invalid && required.length > 0 && pendingEpics.length === 0;
    const prerequisites = id === COMPLETE_SCOPE ? Object.keys(RELEASE_SCOPES).filter((key) => key !== COMPLETE_SCOPE) : [];
    const blockingScopes = prerequisites.filter((key) => scopes[key].verdict !== "GO" || !authenticated ||
      authority.configurationSha256 !== scopes[key].configurationSha256 ||
      authority.build.id !== scopes[key].build.id || authority.build.run !== scopes[key].build.run ||
      authority.build.provenance !== scopes[key].build.provenance ||
      Object.entries(authority.build.sboms).some(([artifact, hash]) => scopes[key].build.sboms[artifact] !== hash) ||
      Object.entries(authority.artifacts).some(([artifact, hash]) => scopes[key].artifacts[artifact] !== hash));
    const blockingGates = Object.keys(gates).filter((key) => gates[key].status !== "APPROVED");
    const go = technical && mergeReady && reviewer?.verdict === "ACCEPT" && blockingScopes.length === 0 &&
      blockingGates.length === 0 && Object.values(owner).every((record) => record.approved);
    const formallyClosed = required.filter((epic) => epic.formallyClosed).length;
    scopes[id] = {
      verdict: go ? "GO" : "PRODUCTION_NO_GO",
      authorityStatus, reviewer, artifacts: authenticated ? authority.artifacts : null,
      configurationSha256: authenticated ? authority.configurationSha256 : null,
      manifestHash: authenticated ? authority.manifestHash : null,
      bundleHash: authenticated ? authority.bundleHash : null,
      evidence: authenticated ? authority.evidence : null,
      build: authenticated ? authority.build : null,
      blockingGates, blockingScopes, pendingEpics, gates,
      decisions: Object.fromEntries(Object.entries(owner).filter(([key]) => key.startsWith("DEC-"))),
      standards: Object.fromEntries(STANDARD_IDS.map((key) => [key, owner[key]])),
      authorizationStages: {
        technicalAcceptance: { status: technical ? "ACCEPTED" : "INCOMPLETE", pendingEpics },
        integrationReadiness: { status: mergeReady ? "READY_FOR_MERGE_DECISION" : "NOT_READY", independentReviewStatus: reviewer?.verdict ?? authorityStatus },
        ownerMergeAuthorization: { status: owner.MERGE.approved && !mergeReady ? "BLOCKED_BY_EVIDENCE" : owner.MERGE.status },
        formalEpicClosure: { status: required.length > 0 && formallyClosed === required.length ? "CLOSED" : "PENDING", formallyClosed, totalEpics: required.length },
        productionReleaseAuthorization: { status: go ? "GO" : "PRODUCTION_NO_GO", productionRecordStatus: owner.PRODUCTION.status, riskAcceptance: "RISK_ACCEPTANCE_NONE" },
      },
    };
  }
  const selected = scopes[selectedScope];
  const { gates, decisions, standards, authorizationStages, verdict: finalPosture } = selected;
  return {
    evaluationMode: "AUTHORITATIVE_FAIL_CLOSED_GATE_EVALUATOR",
    candidate, ledgerErrors, selectedScope,
    governanceModel: governanceRecorded ? "AI_NATIVE_EVIDENCE_BASED_GOVERNANCE_V1" : "ADOPTION_NOT_RECORDED",
    governanceAdoptionRecorded: governanceRecorded,
    ownerDecisionRegister: { candidate: decisionRegisterCandidate, status: decisionRegisterCandidate === candidate.sha ? "CANDIDATE_MATCH_NOT_AUTHORIZATION" : "MISSING_OR_STALE_CANDIDATE" },
    totalEpics: epics.length, formallyClosed: epics.filter((epic) => epic.formallyClosed).length,
    decisions, standards, gates, scopes, authorizationStages, finalPosture,
    authorizationStatus: finalPosture === "GO" ? "AUTHORIZED" : "RELEASE_AUTHORIZATION_PENDING",
  };
}

export function evaluateCheckout({ root, selectedScope, trustFile, trustSha256, bundleDir }) {
  root = realpathSync(root);
  const git = (...args) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (path.resolve(git("rev-parse", "--show-toplevel")) !== path.resolve(root)) throw new Error("CANDIDATE_ROOT_MISMATCH");
  const sha = git("rev-parse", "HEAD^{commit}");
  const candidate = { sha, tree: git("rev-parse", `${sha}^{tree}`), dirty: Boolean(git("status", "--porcelain", "--untracked-files=all")) };
  const entries = new Map(git("ls-tree", "-rtz", candidate.tree).split("\0").filter((entry) => /^(?:100(?:644|755) blob|040000 tree) /.test(entry)).map((entry) => {
    const tab = entry.indexOf("\t");
    const [, type, oid] = entry.slice(0, tab).split(" ");
    return [entry.slice(tab + 1), { type, oid }];
  }));
  const sourceExists = (p) => typeof p === "string" && entries.has(p);
  const read = (file) => {
    const entry = entries.get(path.relative(root, file));
    return entry?.type === "blob" ? git("cat-file", "blob", entry.oid) : null;
  };
  const list = (directory) => {
    const rel = path.relative(root, directory);
    return entries.get(rel)?.type === "tree" ? [...entries.keys()].filter((p) => path.dirname(p) === rel).map((p) => path.basename(p)) : null;
  };
  const ledger = loadRegistry(root, read);
  if (!ledger) throw new Error("Missing canonical Epic ledger");
  const { errors } = validateLedger(ledger, parseWaveDocs(root, read), parseMilestoneDocs(root, read, list));
  const cache = new Map();
  const reviewApplies = (sha, paths) => {
    if (!/^[0-9a-f]{40}$/.test(sha) || !paths.every(sourceExists)) return false;
    const key = JSON.stringify([sha, paths]);
    if (!cache.has(key)) {
      try {
        git("merge-base", "--is-ancestor", sha, candidate.sha);
        // Dependency, schema and policy changes can affect unchanged source
        // paths. Give them explicit weight when reusing historical Epic proof.
        git("--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", sha, candidate.sha, "--", ...paths,
          "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "packages/database/migrations", "AGENTS.md");
        cache.set(key, true);
      } catch { cache.set(key, false); }
    }
    return cache.get(key);
  };
  const readOptional = (name) => read(path.join(root, execDir, name)) ?? "";
  const register = readOptional("FINAL-OWNER-DECISION-REGISTER.md");
  const governance = readOptional("AI-NATIVE-EVIDENCE-BASED-GOVERNANCE-V1.md");
  const agentsGovernance = read(path.join(root, "AGENTS.md")) ?? "";
  const { records, errors: authorityErrors } = loadReleaseAuthority({ root, candidate, requirements: ownerRequirements, trustFile, trustSha256, bundleDir });
  return evaluateEvidence({
    epics: ledger.epics,
    evidence: { sourceExists, reviewApplies },
    candidate,
    ledgerErrors: errors,
    decisionRegisterCandidate: register.match(/\*\*Candidate:\*\*[^\n]*@ `([0-9a-f]{40})`/)?.[1] ?? null,
    governanceRecorded:
      /^\*\*Status:\*\* `ADOPTED_BY_PROJECT_OWNER \(\d{4}-\d{2}-\d{2}\)`/m.test(governance) ||
      /^\*\*Policy:\*\* AI_NATIVE_EVIDENCE_BASED_GOVERNANCE_V1$/m.test(agentsGovernance),
    selectedScope, authorityRecords: records, authorityErrors,
  });
}

export const CORE_RC_REQUIRED_CHECKS = Object.freeze([
  "build",
  "e2e",
  "container-scan",
  "platform-reference-e2e",
]);

export function verifyCoreRcAcceptance({ result, expectedSha, rcEvidenceRaw }) {
  if (result.selectedScope !== "1_core_cms_framework_ga_m00_m08") {
    throw new Error("CORE_RC_SCOPE_REQUIRED");
  }
  if (result.candidate?.dirty !== false) throw new Error("CORE_RC_DIRTY_CANDIDATE");
  if (expectedSha && result.candidate?.sha !== expectedSha) throw new Error("CORE_RC_SHA_MISMATCH");
  if (!Array.isArray(result.ledgerErrors) || result.ledgerErrors.length > 0) throw new Error("CORE_RC_LEDGER_ERRORS");
  if (result.governanceAdoptionRecorded !== true) throw new Error("CORE_RC_GOVERNANCE_NOT_RECORDED");

  const core = result.scopes?.["1_core_cms_framework_ga_m00_m08"];
  if (
    core?.authorityStatus === "VERIFIED" &&
    ["ACCEPT", "ACCEPT_FOR_INTEGRATION_BASELINE"].includes(core?.reviewer?.verdict)
  ) {
    return { mode: "detached_authority", sha: result.candidate.sha };
  }

  if (!rcEvidenceRaw || !rcEvidenceRaw.trim()) {
    throw new Error("CORE_RC_ACCEPTANCE_EVIDENCE_REQUIRED");
  }
  const ev = JSON.parse(rcEvidenceRaw);
  if (ev.schemaVersion !== 1) throw new Error("CORE_RC_INVALID_EVIDENCE_SCHEMA");
  if (ev.scope !== "1_core_cms_framework_ga_m00_m08") throw new Error("CORE_RC_EVIDENCE_SCOPE_MISMATCH");
  if (ev.commit !== result.candidate.sha || ev.tree !== result.candidate.tree) {
    throw new Error("CORE_RC_EVIDENCE_CANDIDATE_MISMATCH");
  }
  if (ev.agent06ReviewVerdict !== "PASS" || ev.agent06ReviewSha !== result.candidate.sha) {
    throw new Error("CORE_RC_INDEPENDENT_REVIEW_REQUIRED");
  }
  const passedChecks = new Set(Array.isArray(ev.passedChecks) ? ev.passedChecks : []);
  for (const required of CORE_RC_REQUIRED_CHECKS) {
    if (!passedChecks.has(required)) {
      throw new Error(`CORE_RC_MISSING_REQUIRED_CHECK:${required}`);
    }
  }
  if (typeof ev.m03PassedCount !== "number" || ev.m03PassedCount < 19 || ev.m03FailedCount !== 0) {
    throw new Error("CORE_RC_M03_EVIDENCE_INCOMPLETE");
  }
  return { mode: "verified_rc_evidence", sha: result.candidate.sha, m03PassedCount: ev.m03PassedCount };
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const scopeArgs = args.filter((arg) => arg.startsWith("--scope="));
  const requireGo = args.includes("--require-go");
  const requireRc = args.includes("--require-rc");
  if (
    scopeArgs.length > 1 ||
    (requireGo && requireRc) ||
    args.some((arg) => arg !== "--require-go" && arg !== "--require-rc" && !arg.startsWith("--scope="))
  ) {
    throw new Error("INVALID_RELEASE_EVALUATOR_ARGUMENTS");
  }
  if ((requireGo || requireRc) && scopeArgs.length !== 1) throw new Error("EXPLICIT_RELEASE_SCOPE_REQUIRED");
  const selectedScope = scopeArgs.length ? scopeArgs[0].slice("--scope=".length) : COMPLETE_SCOPE;
  const result = evaluateCheckout({ root, selectedScope, trustFile: process.env.VIBRESS_RELEASE_TRUST_FILE,
    trustSha256: process.env.VIBRESS_RELEASE_TRUST_SHA256, bundleDir: process.env.VIBRESS_RELEASE_EVIDENCE_DIR });
  console.log(JSON.stringify(result, null, 2));
  if (result.ledgerErrors.length || (requireGo && result.finalPosture !== "GO")) {
    process.exitCode = 1;
    return;
  }
  if (requireRc) {
    verifyCoreRcAcceptance({
      result,
      expectedSha: process.env.GITHUB_SHA || undefined,
      rcEvidenceRaw: process.env.VIBRESS_CORE_RC_EVIDENCE_JSON || "",
    });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
