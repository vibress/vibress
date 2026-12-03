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
const lineage = {
  version: 1, scope: "LINEAGE_ONLY_NO_REPAIR_AUTHORITY", identity: { installationId: "tenant_a", applicationId: "vibress_test", databaseName: "vibress_s03_restore_evidence", systemIdentifier: "7462947215531099123", postgresMajor: 16 },
  ledger: { revoked: false, scope: { installationId: "tenant_a", applicationId: "vibress_test", databaseName: "vibress_s03_restore_evidence", systemIdentifier: "7462947215531099123", epoch: previousEpoch } },
  operation: { admission, outcome: "ADMITTED" }, originalTransaction: { transactionId: "741", commitLsn: "0/16B6D00", commitObservedInWal: true },
} as unknown as BackfillRecoveryPlanInput["lineage"];
const authorization = {
  active: true as const, principalId: "operator_01", tenantId: "tenant_a", installationId: "tenant_a", planDigest: admission.planDigest,
  approvalId, epoch: newEpoch, expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const input = (overrides: Partial<BackfillRecoveryPlanInput> = {}): BackfillRecoveryPlanInput => ({
  lineage, installationId: "tenant_a", applicationId: "vibress_test", databaseName: "vibress_s03_restore_evidence", tenantId: "tenant_a",
  resourceId: "customers", column: "website", currentManifestDigest: admission.manifestDigest, currentPhysicalDigest: admission.physicalDigest,
  targetType: "text", ownership: "tenant", observedRows: { rowIds, digest: admission.beforeRowsDigest, unchangedDataDigest: admission.unchangedDataDigest },
  receipt: null, liveAuthorization: authorization, ...overrides,
});

describe("deterministic BACKFILL recovery planner", () => {
  it("binds a narrowly scoped forward repair to the exact ledger rows and fresh authorization", () => {
    const plan = planBackfillRecovery(input());
    expect(plan).toMatchObject({ disposition: "FORWARD_REPAIR", operationId, transactionId: "741", rowIds, newEpoch });
    expect(plan.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(planBackfillRecovery(input()).digest).toBe(plan.digest);
  });

  it("returns no-op only when target rows, durable receipt, and progress all agree", () => {
    const plan = planBackfillRecovery(input({ observedRows: { rowIds, digest: admission.expectedRowsDigest, unchangedDataDigest: admission.unchangedDataDigest },
      receipt: { operationId, planDigest: admission.planDigest, receiptDigest: admission.expectedReceiptDigest, progressDigest: admission.expectedProgressDigest } }));
    expect(plan.disposition).toBe("ALREADY_COMPLETE");
    expect(plan.newEpoch).toBeNull();
  });

  it("fails closed on missing/stale authorization, wrong tenant, unsorted rows, data drift, or receipt conflict", () => {
    expect(() => planBackfillRecovery(input({ liveAuthorization: null }))).toThrow("LIVE_AUTHORIZATION_REQUIRED");
    expect(() => planBackfillRecovery(input({ liveAuthorization: { ...authorization, epoch: previousEpoch } }))).toThrow("STALE_OR_WRONG_AUTHORIZATION");
    expect(() => planBackfillRecovery(input({ tenantId: "tenant_b" }))).toThrow("OPERATION_SCOPE_MISMATCH");
    expect(() => planBackfillRecovery(input({ observedRows: { rowIds: [...rowIds].reverse(), digest: admission.beforeRowsDigest, unchangedDataDigest: admission.unchangedDataDigest } }))).toThrow("TARGET_ROW_SET_MISMATCH");
    expect(() => planBackfillRecovery(input({ observedRows: { rowIds, digest: digest("drift"), unchangedDataDigest: admission.unchangedDataDigest } }))).toThrow("ROW_STATE_DRIFT");
    expect(() => planBackfillRecovery(input({ receipt: { operationId, planDigest: admission.planDigest, receiptDigest: digest("wrong"), progressDigest: admission.expectedProgressDigest } }))).toThrow("RECEIPT_PROGRESS_CONFLICT");
  });
});
