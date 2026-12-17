/**
 * Proposed detached authority / canonical evaluator integration rehearsal.
 * This is deliberately not a production admission adapter or CLI. Inputs to
 * the rehearsal (including evidence callbacks and trusted pins) are supplied
 * by its test harness, not authenticated by this module.
 */
import { evaluateEvidence } from "./evaluate-release-gates.mjs";
import { verifyDetachedAuthority } from "./verify-detached-release-authority.mjs";

function require(condition, message) {
  if (!condition) throw new Error(message);
}

export function rehearseDetachedEvaluation(signed, context) {
  require(context && typeof context === "object", "Missing evaluation context");
  require(!Object.hasOwn(context, "authorityRecords"), "Caller authority records forbidden");
  const candidate = context.candidate;
  require(candidate && candidate.dirty === false, "Clean frozen candidate required");
  require(/^[0-9a-f]{40}$/.test(candidate.sha ?? "") &&
    /^[0-9a-f]{40}$/.test(candidate.tree ?? ""), "Invalid evaluation candidate");
  require(Array.isArray(context.epics) && Array.isArray(context.ledgerErrors), "Explicit ledger context required");
  require(typeof context.evidence?.sourceExists === "function" &&
    typeof context.evidence?.reviewApplies === "function", "Missing evidence checks");
  require(Buffer.isBuffer(signed?.payload) && signed.payload.length > 0 &&
    signed.payload.length <= 128 * 1024, "Invalid detached payload");
  // Snapshot the exact bytes verified and subsequently parsed. Do not use
  // caller-supplied parsed records or accept a bare verification-status object.
  const payload = Buffer.from(signed.payload);
  const verified = verifyDetachedAuthority({ ...signed, payload });
  require(verified.revision === candidate.sha && verified.tree === candidate.tree,
    "Detached record does not match evaluation candidate");

  // Use WeakSet-verified canonical scope authority records when provided by the
  // detached release-authority verifier (PR #244 contract).
  const authorityRecords = signed.scopeAuthorities ?? {};
  const result = evaluateEvidence({
    epics: context.epics,
    evidence: context.evidence,
    candidate: { sha: candidate.sha, tree: candidate.tree, dirty: false },
    ledgerErrors: context.ledgerErrors,
    decisionRegisterCandidate: context.decisionRegisterCandidate,
    governanceRecorded: context.governanceRecorded,
    authorityRecords,
  });
  // Return diagnostics only. Never expose the evaluator's authorizing result,
  // authority records, or an activation flag; even a positive fixture remains
  // a rehearsal. The canonical CLI and publisher do not consume this output.
  const blockingGates = Object.entries(result.gates)
    .filter(([, gate]) => gate.status !== "APPROVED")
    .map(([id, gate]) => ({ id, status: gate.status }));
  const incompleteScopes = Object.entries(result.scopes)
    .filter(([, scope]) => scope.verdict !== "GO")
    .map(([id]) => id);
  return {
    mode: "DETACHED_AUTHORITY_EVALUATION_REHEARSAL",
    status: "REHEARSAL_ONLY_NOT_AUTHORIZATION",
    candidate: { sha: verified.revision, tree: verified.tree },
    recordDigest: verified.recordDigest,
    canonicalGateConditionsSatisfied: result.finalPosture === "GO",
    blockingGates,
    incompleteScopes,
    ledgerErrorCount: result.ledgerErrors.length,
    formalEpicClosurePending: result.authorizationStages.formalEpicClosure.status !== "CLOSED",
  };
}
