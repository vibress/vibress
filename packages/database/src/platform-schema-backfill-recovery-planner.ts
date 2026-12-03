import { createHash } from "node:crypto";
import { externalBackfillOutcomeDigest, type ExternalBackfillAdmission, type ExternalBackfillCommit } from "@vibress/security";
import type { VerifiedBackfillRestoreEvidence } from "./platform-schema-backfill-recovery-evidence";

export type BackfillRecoveryRefusal =
  | "LINEAGE_NOT_VERIFIED" | "SOURCE_COMMIT_NOT_PROVEN" | "OPERATION_SCOPE_MISMATCH" | "TARGET_ROW_SET_MISMATCH"
  | "UNCHANGED_DATA_DRIFT" | "ROW_STATE_DRIFT" | "RECEIPT_PROGRESS_CONFLICT" | "STALE_OR_WRONG_AUTHORIZATION" | "UNSUPPORTED_TARGET";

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
  readonly freshEpoch: string;
  readonly observedRows: { readonly rowIds: readonly string[]; readonly digest: string; readonly unchangedDataDigest: string };
  readonly receipt: null | { readonly operationId: string; readonly planDigest: string; readonly receiptDigest: string; readonly progressDigest: string; readonly kind: "BACKFILL" | "RECOVERY_REPAIR" };
  /** Optional. This is checked by the pure planner but never establishes authorization itself. */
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
  readonly sourceOperationId: string;
  readonly sourceTransactionId: string;
  readonly sourcePlanDigest: string;
  readonly sourceOutcomeDigest: string;
  readonly repairOperationId: string | null;
  /** Assigned by PostgreSQL inside the corrective transaction, never the source XID. */
  readonly correctiveTransactionId: null;
  readonly repairPlanDigest: string | null;
  readonly approvalId: string | null;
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
  readonly expectedReceiptDigest: string | null;
  readonly expectedProgressDigest: string | null;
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
function hash(value: unknown): string { return createHash("sha256").update(stable(value)).digest("hex"); }
function sameStrings(a: readonly string[], b: readonly string[]): boolean { return a.length === b.length && a.every((value, index) => value === b[index]); }
function deterministicUuid(name: string): string {
  const bytes = createHash("sha256").update(name).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/** Pure deterministic proposal. Live IAM and database facts must be collected by the supported operator. */
export function planBackfillRecovery(input: BackfillRecoveryPlanInput): BackfillRecoveryPlan {
  const evidence = input.lineage;
  const source = evidence.operation;
  const admission: ExternalBackfillAdmission = source.admission;
  const sourceCommit: ExternalBackfillCommit | undefined = source.commit;
  if (evidence.scope !== "LINEAGE_ONLY_NO_REPAIR_AUTHORITY") return fail("LINEAGE_NOT_VERIFIED");
  if (evidence.originalTransaction.commitObservedInWal !== true || source.outcome !== "COMMITTED" || !sourceCommit ||
      sourceCommit.transactionId !== admission.transactionId) return fail("SOURCE_COMMIT_NOT_PROVEN");
  if (evidence.ledger.revoked || admission.operationId !== source.admission.operationId ||
      sourceCommit.rowsDigest !== admission.expectedRowsDigest || sourceCommit.receiptDigest !== admission.expectedReceiptDigest ||
      sourceCommit.progressDigest !== admission.expectedProgressDigest) return fail("OPERATION_SCOPE_MISMATCH");
  if (evidence.identity.installationId !== input.installationId || evidence.identity.applicationId !== input.applicationId ||
      evidence.identity.databaseName !== input.databaseName || evidence.identity.systemIdentifier !== evidence.ledger.scope.systemIdentifier ||
      evidence.ledger.scope.epoch !== admission.previousEpoch || admission.tenantId !== input.tenantId || admission.resourceId !== input.resourceId ||
      admission.column !== input.column || admission.manifestDigest !== input.currentManifestDigest || admission.physicalDigest !== input.currentPhysicalDigest) return fail("OPERATION_SCOPE_MISMATCH");
  if (input.ownership !== "tenant" || input.targetType !== "text" || admission.targetValue.length > 4096 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.freshEpoch) || input.freshEpoch === admission.previousEpoch) return fail("UNSUPPORTED_TARGET");
  const rowIds = [...admission.rowIds].sort();
  if (!sameStrings(rowIds, admission.rowIds) || !sameStrings(rowIds, input.observedRows.rowIds)) return fail("TARGET_ROW_SET_MISMATCH");
  if (input.observedRows.unchangedDataDigest !== admission.unchangedDataDigest) return fail("UNCHANGED_DATA_DRIFT");
  const sourceOutcomeDigest = externalBackfillOutcomeDigest(admission, sourceCommit);
  const sourceState = input.observedRows.digest === admission.beforeRowsDigest;
  if (!sourceState && input.observedRows.digest !== admission.expectedRowsDigest) return fail("ROW_STATE_DRIFT");

  const sourceReceipt = input.receipt?.kind === "BACKFILL" && input.receipt.operationId === admission.operationId &&
    input.receipt.planDigest === admission.planDigest && input.receipt.receiptDigest === admission.expectedReceiptDigest &&
    input.receipt.progressDigest === admission.expectedProgressDigest;
  if (!sourceState && sourceReceipt) {
    return makePlan(input, admission, sourceCommit, sourceOutcomeDigest, "ALREADY_COMPLETE", null, null);
  }
  const repairOperationId = deterministicUuid(stable(["VIBRESS-M03-RECOVERY-REPAIR-ID-V1", admission.operationId, sourceOutcomeDigest, input.freshEpoch,
    admission.beforeRowsDigest, admission.unchangedDataDigest]));
  const repairApprovalId = repairOperationId;
  const repairBase = {
    version: 1 as const, kind: "BACKFILL_RECOVERY_REPAIR_V1" as const, installationId: input.installationId,
    applicationId: input.applicationId, databaseName: input.databaseName, tenantId: input.tenantId,
    sourceOperationId: admission.operationId, sourceTransactionId: sourceCommit.transactionId, sourcePlanDigest: admission.planDigest,
    sourceOutcomeDigest, repairOperationId, approvalId: repairApprovalId, repairEpoch: input.freshEpoch,
    ownership: input.ownership, targetType: input.targetType,
    manifestDigest: input.currentManifestDigest, physicalDigest: input.currentPhysicalDigest,
    restoreEvidenceDigest: evidence.evidenceDigest, restoreTargetName: evidence.restore.targetName,
    restoreTargetLsn: evidence.restore.targetLsn, restoredTimeline: evidence.restore.timeline,
    resourceId: input.resourceId, column: input.column, targetValue: admission.targetValue, rowIds,
    beforeRowsDigest: admission.beforeRowsDigest, expectedRowsDigest: admission.expectedRowsDigest,
    unchangedDataDigest: input.observedRows.unchangedDataDigest,
  };
  const repairPlanDigest = hash(["VIBRESS-M03-BACKFILL-REPAIR-PLAN-V1", repairBase]);
  const expectedReceiptDigest = hash(["VIBRESS-M03-BACKFILL-REPAIR-RECEIPT-V1", repairPlanDigest, repairOperationId, input.freshEpoch, admission.expectedRowsDigest]);
  const expectedProgressDigest = hash(["VIBRESS-M03-BACKFILL-REPAIR-PROGRESS-V1", repairPlanDigest, admission.operationId, repairOperationId, rowIds.length]);

  if (!sourceState) {
    const repairReceipt = input.receipt?.kind === "RECOVERY_REPAIR" && input.receipt.operationId === repairOperationId &&
      input.receipt.planDigest === repairPlanDigest && input.receipt.receiptDigest === expectedReceiptDigest && input.receipt.progressDigest === expectedProgressDigest;
    if (!repairReceipt) return fail("RECEIPT_PROGRESS_CONFLICT");
    return makePlan(input, admission, sourceCommit, sourceOutcomeDigest, "ALREADY_COMPLETE", repairOperationId,
      { repairPlanDigest, approvalId: repairApprovalId, expectedReceiptDigest, expectedProgressDigest });
  }
  if (input.receipt !== null) return fail("RECEIPT_PROGRESS_CONFLICT");
  const authorization = input.liveAuthorization;
  if (authorization && (authorization.active !== true || !/^[a-z][a-z0-9_-]{1,62}$/.test(authorization.principalId) ||
      authorization.installationId !== input.installationId || authorization.tenantId !== input.tenantId ||
      authorization.planDigest !== repairPlanDigest || authorization.approvalId !== repairApprovalId || authorization.epoch !== input.freshEpoch ||
      !Number.isFinite(Date.parse(authorization.expiresAt)) || Date.parse(authorization.expiresAt) <= Date.now())) return fail("STALE_OR_WRONG_AUTHORIZATION");
  return makePlan(input, admission, sourceCommit, sourceOutcomeDigest, "FORWARD_REPAIR", repairOperationId,
    { repairPlanDigest, approvalId: repairApprovalId, expectedReceiptDigest, expectedProgressDigest });
}

function makePlan(input: BackfillRecoveryPlanInput, admission: ExternalBackfillAdmission, sourceCommit: ExternalBackfillCommit, sourceOutcomeDigest: string,
  disposition: BackfillRecoveryPlan["disposition"], repairOperationId: string | null,
  repair: { repairPlanDigest: string; approvalId: string; expectedReceiptDigest: string; expectedProgressDigest: string } | null): BackfillRecoveryPlan {
  const unsigned = {
    version: 1 as const, disposition, sourceOperationId: admission.operationId, sourceTransactionId: sourceCommit.transactionId,
    sourcePlanDigest: admission.planDigest, sourceOutcomeDigest, repairOperationId, correctiveTransactionId: null as null,
    repairPlanDigest: repair?.repairPlanDigest ?? null, approvalId: repair?.approvalId ?? null,
    installationId: input.installationId, applicationId: input.applicationId, databaseName: input.databaseName,
    tenantId: input.tenantId, resourceId: input.resourceId, column: input.column, targetValue: admission.targetValue,
    rowIds: [...admission.rowIds], beforeRowsDigest: input.observedRows.digest, expectedRowsDigest: admission.expectedRowsDigest,
    unchangedDataDigest: input.observedRows.unchangedDataDigest, expectedReceiptDigest: repair?.expectedReceiptDigest ?? null,
    expectedProgressDigest: repair?.expectedProgressDigest ?? null, originalCommitLsn: input.lineage.originalTransaction.commitLsn,
    newEpoch: repairOperationId ? input.freshEpoch : null,
  };
  const digest = repair?.repairPlanDigest ?? hash(["VIBRESS-M03-BACKFILL-RECOVERY-PLAN-V2", unsigned]);
  return Object.freeze({ ...unsigned, rowIds: Object.freeze(unsigned.rowIds), digest });
}
