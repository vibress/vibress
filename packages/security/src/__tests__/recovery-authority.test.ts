import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ObjectStoreRecoveryAuthority,
  recoveryTimelineAncestryDigest,
  type RecoveryAuthorityObjectStore,
  type RecoveryAuthorityScope,
  type RecoveryProofExpectation,
} from "../recovery-authority";

class CasStore implements RecoveryAuthorityObjectStore {
  private readonly objects = new Map<string, { body: Buffer; etag: string }>();
  private readonly histories = new Map<string, Array<{ body: Buffer; etag: string }>>();
  private readonly latestIndexes = new Map<string, number>();
  unavailable = false;
  conflictNext = false;
  async readConditionalObject(key: string, maxBytes: number) {
    if (this.unavailable) throw Error("store unavailable");
    const value = this.objects.get(key);
    if (!value) return null;
    if (value.body.length > maxBytes) throw Error("object exceeds bound");
    return { body: Buffer.from(value.body), etag: value.etag };
  }
  async readVersionedObjectHistory(key: string, maxBytes: number, maxVersions: number) {
    if (this.unavailable) throw Error("store unavailable");
    const versions = this.histories.get(key) ?? [];
    if (versions.length > maxVersions || versions.some(item => item.body.length > maxBytes)) throw Error("history bounds exceeded");
    const latest = this.latestIndexes.get(key) ?? versions.length - 1;
    return [...versions].reverse().map((item, index) => ({ ...item, versionId: `version-${versions.length - index}`,
      isLatest: versions.length - index - 1 === latest, retainUntil: new Date(Date.now() + 3650 * 24 * 60 * 60_000), retentionMode: "COMPLIANCE" as const }));
  }
  rollbackHead(key: string) {
    const versions = this.histories.get(key) ?? [];
    if (versions.length < 2) throw Error("not enough versions");
    this.objects.set(key, versions[0]!);
    this.latestIndexes.set(key, 0);
  }
  async putConditionalObject(input: { key: string; body: Buffer }, expectedEtag: string | null) {
    if (this.unavailable) throw Error("store unavailable");
    if (this.conflictNext) { this.conflictNext = false; throw Error("CAS conflict"); }
    const current = this.objects.get(input.key);
    if (expectedEtag === null ? current !== undefined : current?.etag !== expectedEtag) throw Error("CAS conflict");
    const etag = createHash("sha256").update(input.body).digest("hex");
    const written = { body: Buffer.from(input.body), etag };
    this.objects.set(input.key, written);
    const history = [...(this.histories.get(input.key) ?? []), written];
    this.histories.set(input.key, history);
    this.latestIndexes.set(input.key, history.length - 1);
    return { etag };
  }
}

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const keys = generateKeyPairSync("ed25519");
const identity = { installationId: "recovery_test", applicationId: "recovery_app", databaseName: "vibress_s03_recovery_test",
  databaseOid: "16384", systemIdentifier: "7462947215531099123", postgresMajor: 16 as const };
const ledgerId = randomUUID();
const initialEpoch = randomUUID();
const freshEpoch = randomUUID();
const backupId = randomUUID();
const operationId = randomUUID();
const ancestry = [{ timeline: 2, parentTimeline: 1, forkLsn: "0/00001000", historyDigest: digest("timeline-2.history") }];
const ancestryDigest = recoveryTimelineAncestryDigest(ancestry);
const scope: RecoveryAuthorityScope = {
  identity, issuerId: "recovery_issuer", keyId: digest(keys.publicKey.export({ type: "spki", format: "der" })), ledgerId, initialEpoch,
};
const claims = (previousEpoch = initialEpoch, epoch = freshEpoch) => ({
  identity,
  backup: { backupId, sha256: digest("basebackup-bytes"), sourceSystemIdentifier: identity.systemIdentifier,
    sourceTimeline: 1, checkpointLsn: "0/00000100" },
  restore: { targetName: "m03-pitr-before-chunk", targetLsn: "0/00002000", targetTime: "2026-12-03T12:00:00.000Z",
    restoredTimeline: 2, replayedToLsn: "0/00003000", ancestry, ancestryDigest },
  ledger: { ledgerId, sequence: 41, head: digest("external-operation-ledger-head") },
  operation: { operationId, manifestDigest: digest("manifest"), planDigest: digest("plan"), tenantId: "tenant_a",
    resourceId: "customers", column: "website", expectedRowsDigest: digest("rows"), receiptDigest: digest("receipts"),
    progressDigest: digest("progress"), previousEpoch, freshEpoch: epoch },
});
const expectation = (challenge: string, overrides: Partial<RecoveryProofExpectation> = {}): RecoveryProofExpectation => ({
  challenge, identity, backupId, restoreTargetName: "m03-pitr-before-chunk", restoredTimeline: 2,
  ledgerId, ledgerSequence: 41, ledgerHead: digest("external-operation-ledger-head"), operationId,
  manifestDigest: digest("manifest"), planDigest: digest("plan"), tenantId: "tenant_a", resourceId: "customers", column: "website",
  expectedRowsDigest: digest("rows"), receiptDigest: digest("receipts"), progressDigest: digest("progress"), previousEpoch: initialEpoch, now: Date.now(),
  ...overrides,
});

describe("self-hostable object-store recovery authority contract", () => {
  it("issues a challenge-bound proof and revalidates it against live external CAS head after provider restart", async () => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const challenge = authority.createChallenge();
    const proof = await authority.issueProof(challenge, claims());
    const restarted = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    expect(await restarted.verifyProof(proof, expectation(challenge))).toMatchObject({ operation: { freshEpoch } });
  });

  it.each([
    ["replayed challenge", (_challenge: string) => ({ challenge: randomUUID() })],
    ["cross-installation identity", (_challenge: string) => ({ identity: { ...identity, installationId: "other_install" } })],
    ["substituted backup", (_challenge: string) => ({ backupId: randomUUID() })],
    ["substituted target timeline", (_challenge: string) => ({ restoredTimeline: 3 })],
    ["substituted operation", (_challenge: string) => ({ operationId: randomUUID() })],
    ["substituted tenant", (_challenge: string) => ({ tenantId: "tenant_b" })],
    ["substituted corrective plan", (_challenge: string) => ({ planDigest: digest("other-plan") })],
    ["substituted row evidence", (_challenge: string) => ({ expectedRowsDigest: digest("other-rows") })],
  ])("rejects %s", async (_name, alter) => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const challenge = authority.createChallenge();
    const proof = await authority.issueProof(challenge, claims());
    await expect(authority.verifyProof(proof, expectation(challenge, alter(challenge)))).rejects.toThrow("RECOVERY_AUTHORITY_REFUSED");
  });

  it("rejects malformed, forged, expired, replayed-after-successor, and revoked authority state", async () => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const challenge = authority.createChallenge();
    const proof = await authority.issueProof(challenge, claims());
    await expect(authority.verifyProof({ ...proof, planDigest: digest("forged") }, expectation(challenge))).rejects.toThrow();
    await expect(authority.verifyProof(proof, expectation(challenge, { now: proof.expiresAt + 1 }))).rejects.toThrow("FRESHNESS");
    await expect(authority.verifyProof({ version: 99 }, expectation(challenge))).rejects.toThrow("MALFORMED");
    const nextChallenge = authority.createChallenge();
    await authority.issueProof(nextChallenge, claims(freshEpoch, randomUUID()));
    await expect(authority.verifyProof(proof, expectation(challenge))).rejects.toThrow("STALE_REPLAYED_OR_REVOKED");
    await authority.revoke();
    await expect(authority.verifyProof(proof, expectation(challenge))).rejects.toThrow("STALE_REPLAYED_OR_REVOKED");
    await expect(authority.issueProof(authority.createChallenge(), claims(randomUUID(), randomUUID()))).rejects.toThrow("REVOKED");
  });

  it("detects a signed historical head replayed as the current object-store version", async () => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const challenge = authority.createChallenge();
    const proof = await authority.issueProof(challenge, claims());
    store.rollbackHead("vibress/recovery/v1/recovery_test/head.json");
    await expect(authority.verifyProof(proof, expectation(challenge))).rejects.toThrow("HEAD_ROLLBACK_OR_FORK");
  });

  it("refuses unavailable storage and lost CAS acknowledgements without local fallback", async () => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    store.unavailable = true;
    await expect(authority.initialize()).rejects.toThrow("unavailable");
    store.unavailable = false;
    await authority.initialize();
    store.conflictNext = true;
    await expect(authority.issueProof(authority.createChallenge(), claims())).rejects.toThrow("CAS conflict");
  });

  it("rejects invalid timeline ancestry and cross-epoch issuance", async () => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const invalid = claims();
    const bad = { ...invalid, restore: { ...invalid.restore, ancestry: [{ ...ancestry[0]!, parentTimeline: 9 }] } };
    await expect(authority.issueProof(authority.createChallenge(), bad)).rejects.toThrow("CLAIMS_INVALID");
    await expect(authority.issueProof(authority.createChallenge(), claims(randomUUID(), randomUUID()))).rejects.toThrow("SCOPE_OR_EPOCH");
  });
});
