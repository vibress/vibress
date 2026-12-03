import { createHash } from "node:crypto";
import type { ExternalBackfillAdmission } from "@vibress/security";
import type { VerifiedBackfillRestoreEvidence } from "./platform-schema-backfill-recovery-evidence";

export type BackfillRecoveryRefusal =
  | "LINEAGE_NOT_VERIFIED" | "SOURCE_COMMIT_NOT_PROVEN" | "OPERATION_SCOPE_MISMATCH" | "TARGET_ROW_SET_MISMATCH"
  | "UNCHANGED_DATA_DRIFT" | "ROW_STATE_DRIFT" | "RECEIPT_PROGRESS_CONFLICT" | "LIVE_AUTHORIZATION_REQUIRED"
  | "STALE_OR_WRONG_AUTHORIZATION" | "UNSUPPORTED_TARGET";

export interface BackfillRecoveryPlanInput {
  readonly lineage: VerifiedBackfillRestoreEvidence;
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly column: string;
  readonly currentManifestDigest: string;
  readonly currentPhysicalDigest: string;
  readonly targetType: string;
  readonly ownership: "tenant" | "application";
  readonly observedRows: { readonly rowIds: readonly string[]; readonly digest: string; readonly unchangedDataDigest: string };
  readonly receipt: null | { readonly operationId: string; readonly planDigest: string; readonly receiptDigest: string; readonly progressDigest: string };
  /** Must be populated from authoritative, live IAM + approval reads in the supported operator. */
  readonly liveAuthorization: null | {
    readonly active: true;
    readonly principalId: string;
    readonly tenantId: string;
    readonly installationId: string;
    readonly planDigest: string;
    readonly approvalId: string;
    readonly epoch: string;
    readonly expiresAt: string;
  };
}

export interface BackfillRecoveryPlan {
  readonly version: 1;
  readonly disposition: "FORWARD_REPAIR" | "ALREADY_COMPLETE";
  readonly operationId: string;
  readonly transactionId: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly column: string;
  readonly targetValue: string;
  readonly rowIds: readonly string[];
  readonly beforeRowsDigest: string;
  readonly expectedRowsDigest: string;
  readonly unchangedDataDigest: string;
  readonly expectedReceiptDigest: string;
  readonly expectedProgressDigest: string;
  readonly originalCommitLsn: string;
  readonly newEpoch: string | null;
  readonly digest: string;
}

function fail(code: BackfillRecoveryRefusal): never { throw new Error(`M03_BACKFILL_RECOVERY_REFUSED:${code}`); }
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${stable(object[key])}`).join(",")}}`;
  }
  const result = JSON.stringify(value);
  if (result === undefined) return fail("OPERATION_SCOPE_MISMATCH");
  return result;
}
function sameStrings(a: readonly string[], b: readonly string[]): boolean { return a.length === b.length && a.every((value, index) => value === b[index]); }

/**
 * Pure, deterministic classifier/planner. It does not authenticate IAM, inspect
 * PostgreSQL, or apply SQL; the supported operator must populate every input
 * from its own verified, fresh reads and revalidate the digest before execution.
 */
export function planBackfillRecovery(input: BackfillRecoveryPlanInput): BackfillRecoveryPlan {
  const evidence = input.lineage;
  const operation = evidence.operation;
  const admission: ExternalBackfillAdmission = operation.admission;
  if (evidence.scope !== "LINEAGE_ONLY_NO_REPAIR_AUTHORITY") return fail("LINEAGE_NOT_VERIFIED");
  if (evidence.originalTransaction.commitObservedInWal !== true) return fail("SOURCE_COMMIT_NOT_PROVEN");
  if (evidence.ledger.revoked || operation.admission.operationId !== admission.operationId || operation.outcome === "ROLLED_BACK" ||
    (operation.outcome === "COMMITTED" && operation.commit?.commitLsn !== evidence.originalTransaction.commitLsn)) return fail("OPERATION_SCOPE_MISMATCH");
  if (evidence.identity.installationId !== input.installationId || evidence.identity.applicationId !== input.applicationId ||
    evidence.identity.databaseName !== input.databaseName || evidence.identity.systemIdentifier !== evidence.ledger.scope.systemIdentifier ||
    evidence.ledger.scope.epoch !== admission.previousEpoch || admission.tenantId !== input.tenantId || admission.resourceId !== input.resourceId ||
    admission.column !== input.column || admission.manifestDigest !== input.currentManifestDigest || admission.physicalDigest !== input.currentPhysicalDigest) return fail("OPERATION_SCOPE_MISMATCH");
  if (input.ownership !== "tenant" || input.targetType !== "text" || admission.targetValue.length > 4096) return fail("UNSUPPORTED_TARGET");
  const rowIds = [...admission.rowIds].sort();
  if (!sameStrings(rowIds, admission.rowIds) || !sameStrings(rowIds, input.observedRows.rowIds)) return fail("TARGET_ROW_SET_MISMATCH");
  if (input.observedRows.unchangedDataDigest !== admission.unchangedDataDigest) return fail("UNCHANGED_DATA_DRIFT");
  const rowsAreExpected = input.observedRows.digest === admission.expectedRowsDigest;
  const rowsAreBefore = input.observedRows.digest === admission.beforeRowsDigest;
  if (rowsAreExpected) {
    if (!input.receipt || input.receipt.operationId !== admission.operationId || input.receipt.planDigest !== admission.planDigest ||
      input.receipt.receiptDigest !== admission.expectedReceiptDigest || input.receipt.progressDigest !== admission.expectedProgressDigest) return fail("RECEIPT_PROGRESS_CONFLICT");
    return makePlan(input, admission, "ALREADY_COMPLETE", null);
  }
  if (!rowsAreBefore) return fail("ROW_STATE_DRIFT");
  if (input.receipt !== null) return fail("RECEIPT_PROGRESS_CONFLICT");
  const authorization = input.liveAuthorization;
  if (!authorization || authorization.active !== true) return fail("LIVE_AUTHORIZATION_REQUIRED");
  if (!/^[a-z][a-z0-9_-]{1,62}$/.test(authorization.principalId) || authorization.installationId !== input.installationId || authorization.tenantId !== input.tenantId ||
    authorization.planDigest !== admission.planDigest || authorization.approvalId !== admission.approvalId ||
    authorization.epoch === admission.previousEpoch || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(authorization.epoch) ||
    !Number.isFinite(Date.parse(authorization.expiresAt)) || Date.parse(authorization.expiresAt) <= Date.now()) return fail("STALE_OR_WRONG_AUTHORIZATION");
  return makePlan(input, admission, "FORWARD_REPAIR", authorization.epoch);
}

function makePlan(input: BackfillRecoveryPlanInput, admission: ExternalBackfillAdmission, disposition: BackfillRecoveryPlan["disposition"], newEpoch: string | null): BackfillRecoveryPlan {
  const unsigned = {
    version: 1 as const, disposition, operationId: admission.operationId, transactionId: admission.transactionId,
    installationId: input.installationId, applicationId: input.applicationId, databaseName: input.databaseName,
    tenantId: input.tenantId, resourceId: input.resourceId, column: input.column, targetValue: admission.targetValue,
    rowIds: [...admission.rowIds], beforeRowsDigest: admission.beforeRowsDigest, expectedRowsDigest: admission.expectedRowsDigest,
    unchangedDataDigest: admission.unchangedDataDigest, expectedReceiptDigest: admission.expectedReceiptDigest,
    expectedProgressDigest: admission.expectedProgressDigest, originalCommitLsn: input.lineage.originalTransaction.commitLsn, newEpoch,
  };
  const digest = createHash("sha256").update(stable(["VIBRESS-M03-BACKFILL-RECOVERY-PLAN-V1", unsigned])).digest("hex");
  return Object.freeze({ ...unsigned, rowIds: Object.freeze(unsigned.rowIds), digest });
}
