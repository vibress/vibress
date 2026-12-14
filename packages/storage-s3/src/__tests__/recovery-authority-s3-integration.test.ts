import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreateBucketCommand, HeadBucketCommand, PutObjectLockConfigurationCommand, S3Client } from "@aws-sdk/client-s3";
import { ObjectStoreRecoveryAuthority, recoveryTimelineAncestryDigest } from "../../../security/src/recovery-authority";
import { ExternalBackfillLedger, externalBackfillOutcomeDigest, type ExternalBackfillLedgerScope } from "../../../security/src/external-backfill-ledger";
import { S3StorageProvider } from "../s3-storage-provider";

const endpointHost = process.env.RECOVERY_AUTHORITY_S3_ENDPOINT ? new URL(process.env.RECOVERY_AUTHORITY_S3_ENDPOINT).hostname : "";
const enabled = Boolean(process.env.RECOVERY_AUTHORITY_S3_ENDPOINT) && process.env.RECOVERY_AUTHORITY_S3_DISPOSABLE === "YES" &&
  ["localhost", "127.0.0.1", "::1"].includes(endpointHost);
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe.skipIf(!enabled)("D02-A object-store recovery proof over real S3-compatible CAS", () => {
  const endpoint = process.env.RECOVERY_AUTHORITY_S3_ENDPOINT!;
  const bucket = process.env.RECOVERY_AUTHORITY_S3_BUCKET ?? `recovery-authority-${randomUUID().slice(0, 8)}`;
  const region = process.env.RECOVERY_AUTHORITY_S3_REGION ?? "us-east-1";
  const accessKeyId = process.env.RECOVERY_AUTHORITY_S3_ACCESS_KEY ?? "recovery-test";
  const secretAccessKey = process.env.RECOVERY_AUTHORITY_S3_SECRET_KEY ?? "recovery-test-secret";
  const config = { providerType: "minio" as const, endpoint, region, bucket, accessKeyId, secretAccessKey, forcePathStyle: true };
  const client = new S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } });
  const provider = new S3StorageProvider(config);
  const keys = generateKeyPairSync("ed25519");
  const identity = { installationId: "s3_recovery_test", applicationId: "vibress_test", databaseName: "vibress_s03_recovery_test",
    databaseOid: "16384", systemIdentifier: "7462947215531099123", postgresMajor: 16 as const };
  const ledgerId = randomUUID();
  const initialEpoch = randomUUID();
  const freshEpoch = randomUUID();
  const backupId = randomUUID();
  const operationId = randomUUID();
  const history = [{ timeline: 2, parentTimeline: 1, forkLsn: "0/00001000", historyDigest: digest("postgres/2.history") }];
  const claims = {
    identity,
    backup: { backupId, sha256: digest("pg_basebackup manifest"), sourceSystemIdentifier: identity.systemIdentifier, sourceTimeline: 1, checkpointLsn: "0/00000100" },
    restore: { targetName: "pre-repair-rp", targetLsn: "0/00002000", targetTime: "2026-12-03T12:00:00.000Z", restoredTimeline: 2,
      replayedToLsn: "0/00003000", ancestry: history, ancestryDigest: recoveryTimelineAncestryDigest(history) },
    ledger: { ledgerId, sequence: 41, head: digest("external-ledger-head") },
    operation: { operationId, manifestDigest: digest("operator-manifest"), planDigest: digest("canonical-plan"), tenantId: "tenant_a",
      resourceId: "customers", column: "website", expectedRowsDigest: digest("row-manifest"), receiptDigest: digest("receipt-set"),
      progressDigest: digest("progress-record"), previousEpoch: initialEpoch, freshEpoch },
  };
  const scope = { identity, issuerId: "s3_recovery_issuer", keyId: digest(keys.publicKey.export({ type: "spki", format: "der" })), ledgerId, initialEpoch };
  const objectPrefix = `d02-a-recovery/${randomUUID()}`;
  beforeAll(async () => {
    try { await client.send(new HeadBucketCommand({ Bucket: bucket })); }
    catch { await client.send(new CreateBucketCommand({ Bucket: bucket, ObjectLockEnabledForBucket: true })); }
    await client.send(new PutObjectLockConfigurationCommand({ Bucket: bucket, ObjectLockConfiguration: {
      ObjectLockEnabled: "Enabled", Rule: { DefaultRetention: { Mode: "COMPLIANCE", Days: 3650 } },
    } }));
  });
  afterAll(async () => { client.destroy(); });

  it("enforces If-None-Match and If-Match CAS on the actual configured S3 endpoint", async () => {
    const key = `${objectPrefix}/cas-probe.json`;
    const first = await provider.putConditionalObject({ key, body: Buffer.from('{"v":1}'), contentType: "application/json" }, null);
    expect(first.etag).toBeTruthy();
    await expect(provider.putConditionalObject({ key, body: Buffer.from('{"v":2}') }, null)).rejects.toMatchObject({ code: "STORAGE_CONFLICT" });
    const read = await provider.readConditionalObject(key, 1024);
    expect(read?.body.toString()).toBe('{"v":1}');
    await expect(provider.putConditionalObject({ key, body: Buffer.from('{"v":2}') }, "not-the-current-etag")).rejects.toMatchObject({ code: "STORAGE_CONFLICT" });
    const updated = await provider.putConditionalObject({ key, body: Buffer.from('{"v":2}') }, read!.etag);
    expect((await provider.readConditionalObject(key, 1024))?.etag).toBe(updated.etag);
  });

  it("persists, verifies after provider reconstruction, and invalidates the proof on a newer epoch", async () => {
    const authority = new ObjectStoreRecoveryAuthority(provider, scope, keys.privateKey, keys.publicKey, objectPrefix);
    await authority.initialize();
    const challenge = authority.createChallenge();
    const proof = await authority.issueProof(challenge, claims);
    const restartedAuthority = new ObjectStoreRecoveryAuthority(provider, scope, keys.privateKey, keys.publicKey, objectPrefix);
    const expected = { challenge, identity, backupId, restoreTargetName: "pre-repair-rp", restoredTimeline: 2,
      ledgerId, ledgerSequence: 41, ledgerHead: digest("external-ledger-head"), operationId, manifestDigest: digest("operator-manifest"),
      planDigest: digest("canonical-plan"), tenantId: "tenant_a", resourceId: "customers", column: "website",
      expectedRowsDigest: digest("row-manifest"), receiptDigest: digest("receipt-set"), progressDigest: digest("progress-record"), previousEpoch: initialEpoch };
    expect(await restartedAuthority.verifyProof(proof, expected)).toMatchObject({ operation: { freshEpoch } });
    const repairOperationId = randomUUID();
    const repairPlanDigest = digest("repair-plan");
    const repairAdmissionDigest = digest("repair-admission");
    const repairRowsDigest = claims.operation.expectedRowsDigest;
    const repairReceiptDigest = digest("repair-receipt");
    const repairProgressDigest = digest("repair-progress");
    const approvalId = randomUUID();
    await restartedAuthority.prepareRepair({ proof, repairOperationId, repairPlanDigest, repairAdmissionDigest, repairRowsDigest,
      repairReceiptDigest, repairProgressDigest, approvalId });
    await restartedAuthority.beginCommitReconciliation({ proof, transactionId: "9007199254740993" });
    await restartedAuthority.activateAfterReconciliation(proof, { version: 1, identity, sourceOperationId: operationId,
      repairOperationId, transactionId: "9007199254740993", planDigest: repairPlanDigest, rowsDigest: repairRowsDigest,
      receiptDigest: repairReceiptDigest, progressDigest: repairProgressDigest, approvalId, repairAdmissionDigest,
      ledger: { ledgerId, sequence: 42, head: digest("repair-ledger-commit"), operationId: repairOperationId, outcome: "COMMITTED" },
      databaseJournalDigest: digest("repair-database-journal") });
    const successor = { ...claims, operation: { ...claims.operation, operationId: randomUUID(), previousEpoch: freshEpoch, freshEpoch: randomUUID() } };
    await restartedAuthority.issueProof(restartedAuthority.createChallenge(), successor);
    await expect(restartedAuthority.verifyProof(proof, expected)).rejects.toThrow("STALE_REPLAYED_OR_REVOKED");
    await restartedAuthority.revoke();
    await expect(restartedAuthority.issueProof(restartedAuthority.createChallenge(), { ...successor, operation: { ...successor.operation, previousEpoch: successor.operation.freshEpoch, freshEpoch: randomUUID() } })).rejects.toThrow("REVOKED");
  });

  it("persists exact BACKFILL admission/outcome in the separate versioned S3 ledger", async () => {
    const ledgerScope: ExternalBackfillLedgerScope = { ledgerId: randomUUID(), installationId: "s3_ledger_test", applicationId: "vibress_test",
      databaseName: "vibress_s03_recovery_ledger", systemIdentifier: "7462947215531099123", epoch: randomUUID() };
    const keyPair = generateKeyPairSync("ed25519");
    const operationId = randomUUID();
    const ledger = new ExternalBackfillLedger(provider, ledgerScope, keyPair.privateKey, keyPair.publicKey, objectPrefix);
    await ledger.initialize();
    const rowIds = ["00000000-0000-4000-8000-000000000001"];
    const targetValue = "https://example.test";
    const expectedRowsDigest = digest(JSON.stringify(rowIds.map(id => ({ id, value: JSON.stringify(targetValue) }))));
    const admission = { operationId, transactionId: "741", approvalId: randomUUID(), planDigest: digest("ledger-plan"), manifestDigest: digest("ledger-manifest"),
      physicalDigest: digest("ledger-catalog"), tenantId: "tenant_a", resourceId: "customers", column: "website", targetValue,
      rowIds, beforeRowsDigest: digest("before"), unchangedDataDigest: digest("unchanged"), expectedRowsDigest,
      expectedReceiptDigest: digest("receipt"), expectedProgressDigest: digest("progress"), previousEpoch: ledgerScope.epoch, admittedAt: new Date().toISOString() };
    await ledger.admit(admission);
    const commit = { transactionId: "741", commitLsn: "0/16B6C50", committedAt: new Date().toISOString(), rowsDigest: expectedRowsDigest,
      receiptDigest: digest("receipt"), progressDigest: digest("progress") };
    const completed = await ledger.commit(operationId, commit);
    const repairOperationId = randomUUID();
    const repairAdmission = { repairOperationId, sourceOperationId: operationId, sourceTransactionId: commit.transactionId,
      sourcePlanDigest: admission.planDigest, sourceOutcomeDigest: externalBackfillOutcomeDigest(admission, commit),
      installationId: ledgerScope.installationId, applicationId: ledgerScope.applicationId, databaseName: ledgerScope.databaseName,
      systemIdentifier: ledgerScope.systemIdentifier, tenantId: admission.tenantId, resourceId: admission.resourceId, column: admission.column,
      targetValue, rowIds, beforeRowsDigest: admission.beforeRowsDigest, unchangedDataDigest: admission.unchangedDataDigest,
      expectedRowsDigest, repairPlanDigest: digest("repair-plan"), approvalId: randomUUID(), previousEpoch: ledgerScope.epoch,
      freshEpoch: randomUUID(), expectedReceiptDigest: digest("repair-receipt"), expectedProgressDigest: digest("repair-progress"),
      admittedAt: new Date().toISOString() };
    await ledger.admitRepair(repairAdmission);
    const repairCommit = { correctiveTransactionId: "18446744073709551615", commitLsn: "0/16B6C51",
      committedAt: new Date().toISOString(), rowsDigest: expectedRowsDigest, receiptDigest: repairAdmission.expectedReceiptDigest,
      progressDigest: repairAdmission.expectedProgressDigest };
    const repaired = await ledger.commitRepair(repairOperationId, repairCommit);
    const reopened = new ExternalBackfillLedger(provider, ledgerScope, keyPair.privateKey, keyPair.publicKey, objectPrefix);
    expect(await reopened.snapshot()).toMatchObject({ sequence: 5, head: repaired.head, operations: [{ outcome: "COMMITTED", commit }],
      repairs: [{ outcome: "COMMITTED", admission: { repairOperationId, sourceOperationId: operationId }, commit: repairCommit }] });
    expect(repaired.head).not.toBe(completed.head);
  });

  it("allows one real S3 CAS winner for concurrent external-ledger admissions", async () => {
    const ledgerScope: ExternalBackfillLedgerScope = { ledgerId: randomUUID(), installationId: "s3_ledger_race", applicationId: "vibress_test",
      databaseName: "vibress_s03_recovery_race", systemIdentifier: "7462947215531099123", epoch: randomUUID() };
    const keyPair = generateKeyPairSync("ed25519");
    const ledger = new ExternalBackfillLedger(provider, ledgerScope, keyPair.privateKey, keyPair.publicKey, objectPrefix);
    await ledger.initialize();
    const rowId = "00000000-0000-4000-8000-000000000003";
    const targetValue = "https://example.test";
    const expectedRowsDigest = digest(JSON.stringify([{ id: rowId, value: JSON.stringify(targetValue) }]));
    const makeAdmission = (operationId: string) => ({ operationId, transactionId: "742", approvalId: randomUUID(), planDigest: digest("race-plan"),
      manifestDigest: digest("race-manifest"), physicalDigest: digest("race-catalog"), tenantId: "tenant_a", resourceId: "customers", column: "website", targetValue,
      rowIds: [rowId], beforeRowsDigest: digest("race-before"), unchangedDataDigest: digest("race-unchanged"), expectedRowsDigest,
      expectedReceiptDigest: digest("race-receipt"), expectedProgressDigest: digest("race-progress"), previousEpoch: ledgerScope.epoch, admittedAt: new Date().toISOString() });
    const outcomes = await Promise.allSettled([ledger.admit(makeAdmission(randomUUID())), ledger.admit(makeAdmission(randomUUID()))]);
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.status === "rejected")).toHaveLength(1);
    expect((await ledger.snapshot()).operations).toHaveLength(1);
  });

  it("detects a signed historical head replayed as the latest S3 version", async () => {
    const rollbackPrefix = `${objectPrefix}/rollback`;
    const authority = new ObjectStoreRecoveryAuthority(provider, scope, keys.privateKey, keys.publicKey, rollbackPrefix);
    await authority.initialize();
    const challenge = authority.createChallenge();
    await authority.issueProof(challenge, claims);
    const headKey = `${rollbackPrefix}/s3_recovery_test/head.json`;
    const history = await provider.readVersionedObjectHistory(headKey, 128 * 1024, 100);
    expect(history.length).toBe(2);
    expect(history[0]?.isLatest).toBe(true);
    await provider.putConditionalObject({ key: headKey, body: history[1]!.body, contentType: "application/json" }, history[0]!.etag);
    await expect(authority.issueProof(authority.createChallenge(), claims)).rejects.toThrow("HEAD_ROLLBACK_OR_FORK");
  });
});
