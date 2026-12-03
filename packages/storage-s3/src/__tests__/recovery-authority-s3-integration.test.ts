import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreateBucketCommand, HeadBucketCommand, PutObjectLockConfigurationCommand, S3Client } from "@aws-sdk/client-s3";
import { ObjectStoreRecoveryAuthority, recoveryTimelineAncestryDigest } from "../../../security/src/recovery-authority";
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
    const successor = { ...claims, operation: { ...claims.operation, operationId: randomUUID(), previousEpoch: freshEpoch, freshEpoch: randomUUID() } };
    await restartedAuthority.issueProof(restartedAuthority.createChallenge(), successor);
    await expect(restartedAuthority.verifyProof(proof, expected)).rejects.toThrow("STALE_REPLAYED_OR_REVOKED");
    await restartedAuthority.revoke();
    await expect(restartedAuthority.issueProof(restartedAuthority.createChallenge(), { ...successor, operation: { ...successor.operation, previousEpoch: successor.operation.freshEpoch, freshEpoch: randomUUID() } })).rejects.toThrow("REVOKED");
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
