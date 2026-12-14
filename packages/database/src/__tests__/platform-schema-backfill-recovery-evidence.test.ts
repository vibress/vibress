import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { restoreControllerRecordMessage, verifyRestoreControllerRecord, type RestoreControllerRecord } from "../platform-schema-backfill-recovery-evidence";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const sha = "a".repeat(64);
const uuid = "00000000-0000-4000-8000-000000000001";
function signedRecord(overrides: Partial<Omit<RestoreControllerRecord, "signature">> = {}): RestoreControllerRecord {
  const unsigned = {
    version: 1 as const, controllerId: "m03_pitr_controller", restoreId: uuid, issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(), installationId: "tenant_a", applicationId: "vibress_test",
    databaseName: "vibress_s03_restore_evidence", databaseOid: "16384", systemIdentifier: "7462947215531099123",
    backupId: uuid, backupManifestSha256: sha, backupTimeline: 1, restoreTargetName: "d02_backfill_start",
    restoreTargetLsn: "0/16B6C50", restoreTargetTime: "2026-11-30T12:00:00.000Z", restoredTimeline: 2,
    replayedToLsn: "0/16B6D00", restoreLogSha256: sha, planDigest: sha, manifestDigest: sha, physicalDigest: sha,
    operationId: "00000000-0000-4000-8000-000000000002", ledgerId: "00000000-0000-4000-8000-000000000003",
    ledgerSequence: 3, ledgerHead: sha, recoveryEpoch: "00000000-0000-4000-8000-000000000004", ...overrides,
  };
  return { ...unsigned, signature: sign(null, restoreControllerRecordMessage(unsigned), privateKey).toString("base64url") };
}

describe("trusted PostgreSQL restore-controller record", () => {
  it("verifies the pinned Ed25519 signature and returns an immutable exact record", () => {
    const record = signedRecord();
    expect(verifyRestoreControllerRecord(record, publicKey)).toEqual(record);
    expect(Object.isFrozen(verifyRestoreControllerRecord(record, publicKey))).toBe(true);
  });

  it("rejects tampering, extra fields, wrong keys, and expired controller assertions", () => {
    const record = signedRecord();
    expect(() => verifyRestoreControllerRecord({ ...record, restoreTargetLsn: "0/16B6D00" }, publicKey)).toThrow("CONTROLLER_RECORD");
    expect(() => verifyRestoreControllerRecord({ ...record, unexpected: true }, publicKey)).toThrow("CONTROLLER_RECORD");
    expect(() => verifyRestoreControllerRecord(signedRecord(), generateKeyPairSync("ed25519").publicKey)).toThrow("CONTROLLER_RECORD");
    const expired = signedRecord({ issuedAt: new Date(Date.now() - 120_000).toISOString(), expiresAt: new Date(Date.now() - 60_000).toISOString() });
    expect(() => verifyRestoreControllerRecord(expired, publicKey)).toThrow("CONTROLLER_RECORD");
  });
});
