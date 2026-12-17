import { describe, expect, it } from "vitest";
import { planBackfillRecovery, type BackfillRecoveryPlanInput } from "../platform-schema-backfill-recovery-planner";

const digest = (text: string) => `${text}`.padEnd(64, "0").slice(0, 64);
const operationId = "00000000-0000-4000-8000-000000000001";
const previousEpoch = "00000000-0000-4000-8000-000000000002";
const newEpoch = "00000000-0000-4000-8000-000000000003";
const approvalId = "00000000-0000-4000-8000-000000000004";
const rowIds = ["00000000-0000-4000-8000-000000000005", "00000000-0000-4000-8000-000000000006"];
const admission = {
  operationId, transactionId: "741", approvalId, planDigest: digest("plan"), manifestDigest: digest("manifest"), physicalDigest: digest("physical"),
  tenantId: "tenant_a", resourceId: "customers", column: "website", targetValue: "https://example.test", rowIds,
  beforeRowsDigest: digest("before"), unchangedDataDigest: digest("unchanged"), expectedRowsDigest: digest("expected"),
  expectedReceiptDigest: digest("receipt"), expectedProgressDigest: digest("progress"), previousEpoch, admittedAt: "2026-11-30T12:00:00.000Z",
};
const sourceCommit = { transactionId: "741", commitLsn: "0/16B6D00", committedAt: "2026-11-30T12:01:00.000Z",
  rowsDigest: admission.expectedRowsDigest, receiptDigest: admission.expectedReceiptDigest, progressDigest: admission.expectedProgressDigest };
const lineage = {
  version: 1, scope: "LINEAGE_ONLY_NO_REPAIR_AUTHORITY", evidenceDigest: digest("restore-evidence"), controllerId: "restore_controller",
  restoreId: "00000000-0000-4000-8000-000000000007",
  identity: { installationId: "tenant_a", applicationId: "vibress_test", databaseName: "vibress_s03_restore_evidence", databaseOid: "16384", systemIdentifier: "7462947215531099123", postgresMajor: 16 },
  restore: { targetName: "restore_point", targetLsn: "0/16B7000", targetTime: "2026-11-30T12:00:00.000Z", timeline: 2, replayedToLsn: "0/16B8000", ancestry: [] },
  ledger: { revoked: false, scope: { installationId: "tenant_a", applicationId: "vibress_test", databaseName: "vibress_s03_restore_evidence", systemIdentifier: "7462947215531099123", epoch: previousEpoch } },
  operation: { admission, outcome: "COMMITTED", commit: sourceCommit },
  originalTransaction: { transactionId: "741", commitLsn: "0/16B6D00", commitObservedInWal: true },
} as unknown as BackfillRecoveryPlanInput["lineage"];
const input = (overrides: Partial<BackfillRecoveryPlanInput> = {}): BackfillRecoveryPlanInput => ({
  lineage, installationId: "tenant_a", applicationId: "vibress_test", databaseName: "vibress_s03_restore_evidence", tenantId: "tenant_a",
  resourceId: "customers", column: "website", currentManifestDigest: admission.manifestDigest, currentPhysicalDigest: admission.physicalDigest,
  targetType: "text", ownership: "tenant", freshEpoch: newEpoch,
  observedRows: { rowIds, digest: admission.beforeRowsDigest, unchangedDataDigest: admission.unchangedDataDigest },
  receipt: null, liveAuthorization: null, ...overrides,
});

function authorizedInput(overrides: Partial<BackfillRecoveryPlanInput> = {}): BackfillRecoveryPlanInput {
  const base = input(overrides);
  const proposal = planBackfillRecovery({ ...base, liveAuthorization: null });
  return { ...base, liveAuthorization: { active: true, principalId: "operator_01", tenantId: "tenant_a", installationId: "tenant_a",
    planDigest: proposal.digest, approvalId: proposal.approvalId!, epoch: newEpoch, expiresAt: new Date(Date.now() + 60_000).toISOString() } };
}

describe("deterministic BACKFILL recovery planner", () => {
  it("creates a deterministic, corrective-XID-free proposal and checks fresh exact authorization when supplied", () => {
    const proposal = planBackfillRecovery(input());
    expect(proposal).toMatchObject({ disposition: "FORWARD_REPAIR", sourceOperationId: operationId, sourceTransactionId: "741",
      correctiveTransactionId: null, rowIds, newEpoch, repairOperationId: expect.any(String), approvalId: expect.any(String),
      expectedRowsDigest: admission.expectedRowsDigest });
    expect(proposal.digest).toBe(proposal.repairPlanDigest);
    expect(planBackfillRecovery(input()).digest).toBe(proposal.digest);
    expect(planBackfillRecovery(authorizedInput()).digest).toBe(proposal.digest);
    expect(() => planBackfillRecovery({ ...authorizedInput(), liveAuthorization: { ...authorizedInput().liveAuthorization!, epoch: previousEpoch } })).toThrow("STALE_OR_WRONG_AUTHORIZATION");
  });

  it("returns no-op only for exact source or corrective receipts plus expected target rows", () => {
    const sourceComplete = planBackfillRecovery(input({ observedRows: { rowIds, digest: admission.expectedRowsDigest, unchangedDataDigest: admission.unchangedDataDigest },
      receipt: { kind: "BACKFILL", operationId, planDigest: admission.planDigest, receiptDigest: admission.expectedReceiptDigest, progressDigest: admission.expectedProgressDigest } }));
    expect(sourceComplete).toMatchObject({ disposition: "ALREADY_COMPLETE", repairOperationId: null, newEpoch: null });

    const proposal = planBackfillRecovery(input());
    const repaired = planBackfillRecovery(input({ observedRows: { rowIds, digest: admission.expectedRowsDigest, unchangedDataDigest: admission.unchangedDataDigest },
      receipt: { kind: "RECOVERY_REPAIR", operationId: proposal.repairOperationId!, planDigest: proposal.digest,
        receiptDigest: proposal.expectedReceiptDigest!, progressDigest: proposal.expectedProgressDigest! } }));
    expect(repaired).toMatchObject({ disposition: "ALREADY_COMPLETE", repairOperationId: proposal.repairOperationId, newEpoch, digest: proposal.digest });
  });

  it("fails closed on missing source commit, wrong scope, row drift, incomplete receipts, or stale authorization", () => {
    expect(() => planBackfillRecovery(input({ lineage: { ...lineage, operation: { admission, outcome: "ADMITTED" } } as unknown as BackfillRecoveryPlanInput["lineage"] }))).toThrow("SOURCE_COMMIT_NOT_PROVEN");
    expect(() => planBackfillRecovery(input({ tenantId: "tenant_b" }))).toThrow("OPERATION_SCOPE_MISMATCH");
    expect(() => planBackfillRecovery(input({ observedRows: { rowIds: [...rowIds].reverse(), digest: admission.beforeRowsDigest, unchangedDataDigest: admission.unchangedDataDigest } }))).toThrow("TARGET_ROW_SET_MISMATCH");
    expect(() => planBackfillRecovery(input({ observedRows: { rowIds, digest: digest("drift"), unchangedDataDigest: admission.unchangedDataDigest } }))).toThrow("ROW_STATE_DRIFT");
    expect(() => planBackfillRecovery(input({ receipt: { kind: "BACKFILL", operationId, planDigest: admission.planDigest,
      receiptDigest: digest("wrong"), progressDigest: admission.expectedProgressDigest } }))).toThrow("RECEIPT_PROGRESS_CONFLICT");
    expect(() => planBackfillRecovery({ ...authorizedInput(), liveAuthorization: { ...authorizedInput().liveAuthorization!, planDigest: admission.planDigest } })).toThrow("STALE_OR_WRONG_AUTHORIZATION");
  });
});
