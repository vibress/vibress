import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ObjectStoreRecoveryAuthority,
  recoveryTimelineAncestryDigest,
  signRestoreControllerObservation,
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
  failAfterWriteKey: string | null = null;
  loseNextEventAck = false;
  async readConditionalObject(key: string, maxBytes: number) {
    if (this.unavailable) throw Error("store unavailable");
    const value = this.objects.get(key);
    if (!value) return null;
    if (value.body.length > maxBytes) throw Error("object exceeds bound");
    return { body: Buffer.from(value.body), etag: value.etag };
  }
  async listVersionedObjectKeys(prefix: string, maxKeys: number) {
    if (this.unavailable) throw Error("store unavailable");
    const keys = [...this.histories.keys()].filter(key => key.startsWith(prefix)).sort();
    if (keys.length > maxKeys) throw Error("key listing exceeds bound");
    return keys;
  }
  injectObject(key: string, body: Buffer) {
    const etag = digest(body);
    const value = { body: Buffer.from(body), etag };
    this.objects.set(key, value);
    this.histories.set(key, [value]);
    this.latestIndexes.set(key, 0);
  }
  removeObject(key: string) {
    this.objects.delete(key);
    this.histories.delete(key);
    this.latestIndexes.delete(key);
  }
  removePrefix(prefix: string) {
    const key = [...this.histories.keys()].find(candidate => candidate.startsWith(prefix));
    if (key) this.removeObject(key);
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
    if (this.failAfterWriteKey === input.key) { this.failAfterWriteKey = null; throw Error("write acknowledgement lost"); }
    if (this.loseNextEventAck && input.key.includes("/events/")) { this.loseNextEventAck = false; throw Error("event acknowledgement lost"); }
    return { etag };
  }
}

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const keys = generateKeyPairSync("ed25519");
const controllerKeys = generateKeyPairSync("ed25519");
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
  it("issues only controller-authenticated proofs outside test-only claim injection", async () => {
    const store = new CasStore();
    const controllerKeyId = digest(controllerKeys.publicKey.export({ type: "spki", format: "der" }));
    const controllerScope = { ...scope, restoreControllerKeyId: controllerKeyId };
    const authority = new ObjectStoreRecoveryAuthority(store, controllerScope, keys.privateKey, keys.publicKey,
      "vibress/recovery/v1", controllerKeys.publicKey);
    await authority.initialize();
    const challenge = authority.createChallenge();
    const claimSet = claims();
    const now = Date.now();
    const observation = signRestoreControllerObservation({
      version: 1, controllerId: "restore_controller", challenge, issuedAt: now, expiresAt: now + 30_000,
      claims: claimSet,
      backupVerification: { verifier: "pg_verifybackup", succeeded: true, manifestSha256: claimSet.backup.sha256 },
      restoreVerification: { databaseName: identity.databaseName, databaseOid: identity.databaseOid, systemIdentifier: identity.systemIdentifier,
        timeline: claimSet.restore.restoredTimeline, isInRecovery: false, replayedToLsn: claimSet.restore.replayedToLsn,
        targetName: claimSet.restore.targetName, targetLsn: claimSet.restore.targetLsn },
      ledgerVerification: { ledgerId: claimSet.ledger.ledgerId, sequence: claimSet.ledger.sequence, head: claimSet.ledger.head,
        operationId: claimSet.operation.operationId, planDigest: claimSet.operation.planDigest,
        expectedRowsDigest: claimSet.operation.expectedRowsDigest, receiptDigest: claimSet.operation.receiptDigest,
        progressDigest: claimSet.operation.progressDigest },
    }, controllerKeys.privateKey);
    expect(authority.verifyControllerObservation(challenge, observation).claims.operation.freshEpoch).toBe(freshEpoch);
    expect(await authority.recoveryState()).toMatchObject({ state: "ACTIVE", activeEpoch: initialEpoch });
    const proof = await authority.issueProofFromControllerObservation(challenge, observation);
    expect(await authority.verifyProof(proof, expectation(challenge))).toBeDefined();
    await expect(authority.issueProofFromControllerObservation(challenge, { ...observation, claims: { ...claimSet, ledger: { ...claimSet.ledger, head: digest("substituted") } } }))
      .rejects.toThrow("CONTROLLER_OBSERVATION_SIGNATURE");
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      await expect(authority.issueProof(authority.createChallenge(), claims())).rejects.toThrow("UNTRUSTED_CALLER_CLAIMS");
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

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

  it("reserves rather than activates an epoch, then activates only after exact commit reconciliation", async () => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const challenge = authority.createChallenge();
    const proof = await authority.issueProof(challenge, claims());
    expect(await authority.recoveryState()).toMatchObject({ state: "RECOVERY_PENDING", activeEpoch: initialEpoch, pending: { freshEpoch } });
    await expect(authority.beginCommitReconciliation({ proof, transactionId: "18446744073709551616" })).rejects.toThrow("XID8_INVALID");
    const repairOperationId = randomUUID();
    const repairPlanDigest = digest("repair-plan");
    const repairAdmissionDigest = digest("repair-admission");
    const repairRowsDigest = digest("rows");
    const repairReceiptDigest = digest("repair-receipt");
    const repairProgressDigest = digest("repair-progress");
    const approvalId = randomUUID();
    await authority.prepareRepair({ proof, repairOperationId, repairPlanDigest, repairAdmissionDigest,
      repairRowsDigest, repairReceiptDigest, repairProgressDigest, approvalId });
    await authority.prepareRepair({ proof, repairOperationId, repairPlanDigest, repairAdmissionDigest,
      repairRowsDigest, repairReceiptDigest, repairProgressDigest, approvalId });
    expect(await authority.recoveryState()).toMatchObject({ state: "REPAIR_PREPARED", activeEpoch: initialEpoch });
    await authority.beginCommitReconciliation({ proof, transactionId: "18446744073709551615" });
    await authority.beginCommitReconciliation({ proof, transactionId: "18446744073709551615" });
    expect(await authority.recoveryState()).toMatchObject({ state: "COMMIT_RECONCILIATION", activeEpoch: initialEpoch });
    const evidence = {
      version: 1 as const, identity, sourceOperationId: operationId, repairOperationId, transactionId: "18446744073709551615",
      planDigest: repairPlanDigest, rowsDigest: repairRowsDigest, receiptDigest: repairReceiptDigest, progressDigest: repairProgressDigest,
      approvalId, repairAdmissionDigest,
      ledger: { ledgerId, sequence: 42, head: digest("committed-repair-head"), operationId: repairOperationId, outcome: "COMMITTED" as const },
      databaseJournalDigest: digest("database-journal"),
    };
    await expect(authority.activateAfterReconciliation(proof, { ...evidence, rowsDigest: digest("substituted") })).rejects.toThrow("RECONCILIATION_EVIDENCE_MISMATCH");
    await authority.activateAfterReconciliation(proof, evidence);
    await authority.activateAfterReconciliation(proof, evidence);
    await expect(authority.activateAfterReconciliation(proof, { ...evidence, databaseJournalDigest: digest("substituted-journal") }))
      .rejects.toThrow("RECONCILIATION_EVIDENCE_MISMATCH");
    expect(await authority.recoveryState()).toMatchObject({ state: "ACTIVE", activeEpoch: freshEpoch, pending: null });
    await expect(authority.verifyProof({ ...proof, planDigest: digest("forged") }, expectation(challenge))).rejects.toThrow();
    await expect(authority.verifyProof(proof, expectation(challenge, { now: proof.expiresAt + 1 }))).rejects.toThrow("FRESHNESS");
    await expect(authority.verifyProof({ version: 99 }, expectation(challenge))).rejects.toThrow("MALFORMED");
    const nextChallenge = authority.createChallenge();
    const nextEpoch = randomUUID();
    const nextProof = await authority.issueProof(nextChallenge, claims(freshEpoch, nextEpoch));
    await expect(authority.verifyProof(proof, expectation(challenge))).rejects.toThrow("STALE_REPLAYED_OR_REVOKED");
    await authority.revoke();
    await expect(authority.verifyProof(nextProof, expectation(nextChallenge, { previousEpoch: freshEpoch }))).rejects.toThrow("STALE_REPLAYED_OR_REVOKED");
    await expect(authority.issueProof(authority.createChallenge(), claims(randomUUID(), randomUUID()))).rejects.toThrow("REVOKED");
  });

  it("fails closed on a lost head-write acknowledgement and recovers the exact proof after a lost event acknowledgement", async () => {
    const incompleteStore = new CasStore();
    const incomplete = new ObjectStoreRecoveryAuthority(incompleteStore, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await incomplete.initialize();
    incompleteStore.failAfterWriteKey = "vibress/recovery/v1/recovery_test/head.json";
    await expect(incomplete.issueProof(incomplete.createChallenge(), claims())).rejects.toThrow("write acknowledgement lost");
    const fencedRestart = new ObjectStoreRecoveryAuthority(incompleteStore, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await expect(fencedRestart.recoveryState()).rejects.toThrow("AUTHORITY_EVENT_MISSING_OR_CHANGED");

    const uncertainStore = new CasStore();
    const uncertain = new ObjectStoreRecoveryAuthority(uncertainStore, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await uncertain.initialize();
    const challenge = uncertain.createChallenge();
    uncertainStore.failAfterWriteKey = `vibress/recovery/v1/recovery_test/events/000000000002-`;
    // The fake store matches exact keys, so derive the event key from the signed head write by failing on the second write instead.
    uncertainStore.failAfterWriteKey = null;
    const failEvent = uncertainStore.putConditionalObject.bind(uncertainStore);
    let successfulWrites = 0;
    uncertainStore.putConditionalObject = async (input, etag) => {
      const result = await failEvent(input, etag);
      successfulWrites += 1;
      if (successfulWrites === 2) throw Error("event acknowledgement lost");
      return result;
    };
    await expect(uncertain.issueProof(challenge, claims())).rejects.toThrow("event acknowledgement lost");
    const restarted = new ObjectStoreRecoveryAuthority(uncertainStore, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    const recovered = await restarted.reservedProofForChallenge(challenge);
    expect(await restarted.recoveryState()).toMatchObject({ state: "RECOVERY_PENDING", pending: { challenge, freshEpoch } });
    await expect(restarted.verifyProof(recovered, expectation(challenge))).resolves.toBeDefined();
  });

  it("reconciles prepared, commit-intent, and activated states after process restart at event-ack boundaries", async () => {
    const store = new CasStore();
    let authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const challenge = authority.createChallenge();
    const proof = await authority.issueProof(challenge, claims());
    const preparation = { proof, repairOperationId: randomUUID(), repairPlanDigest: digest("crash-repair-plan"),
      repairAdmissionDigest: digest("crash-repair-admission"), repairRowsDigest: digest("crash-rows"),
      repairReceiptDigest: digest("crash-receipt"), repairProgressDigest: digest("crash-progress"), approvalId: randomUUID() };
    store.loseNextEventAck = true;
    await expect(authority.prepareRepair(preparation)).rejects.toThrow("EVENT_WRITE_UNCONFIRMED_FENCED");
    authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await expect(authority.prepareRepair(preparation)).resolves.toMatchObject({ state: "REPAIR_PREPARED" });

    store.loseNextEventAck = true;
    await expect(authority.beginCommitReconciliation({ proof, transactionId: "9007199254740993" })).rejects.toThrow("EVENT_WRITE_UNCONFIRMED_FENCED");
    authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await expect(authority.beginCommitReconciliation({ proof, transactionId: "9007199254740993" })).resolves.toMatchObject({ state: "COMMIT_RECONCILIATION" });

    const evidence = { version: 1 as const, identity, sourceOperationId: operationId, repairOperationId: preparation.repairOperationId,
      transactionId: "9007199254740993", planDigest: preparation.repairPlanDigest, rowsDigest: preparation.repairRowsDigest,
      receiptDigest: preparation.repairReceiptDigest, progressDigest: preparation.repairProgressDigest, approvalId: preparation.approvalId,
      repairAdmissionDigest: preparation.repairAdmissionDigest,
      ledger: { ledgerId, sequence: 42, head: digest("crash-repair-committed"), operationId: preparation.repairOperationId, outcome: "COMMITTED" as const },
      databaseJournalDigest: digest("crash-database-journal") };
    store.loseNextEventAck = true;
    await expect(authority.activateAfterReconciliation(proof, evidence)).rejects.toThrow("EVENT_WRITE_UNCONFIRMED_FENCED");
    authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await expect(authority.activateAfterReconciliation(proof, evidence)).resolves.toMatchObject({ state: "ACTIVE", activeEpoch: freshEpoch, pending: null });
    await expect(authority.activateAfterReconciliation(proof, { ...evidence, databaseJournalDigest: digest("different") })).rejects.toThrow("RECONCILIATION_EVIDENCE_MISMATCH");
  });

  it("refuses missing event history and orphaned/forked sequence events", async () => {
    const prefix = `vibress/recovery/v1/${identity.installationId}/events/`;
    const missingStore = new CasStore();
    const missingAuthority = new ObjectStoreRecoveryAuthority(missingStore, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await missingAuthority.initialize();
    const challenge = missingAuthority.createChallenge();
    const proof = await missingAuthority.issueProof(challenge, claims());
    missingStore.removePrefix(`${prefix}${String(proof.authoritySequence).padStart(12, "0")}-`);
    await expect(missingAuthority.verifyProof(proof, expectation(challenge))).rejects.toThrow("AUTHORITY_EVENT_MISSING_OR_CHANGED");

    const forkStore = new CasStore();
    const forkAuthority = new ObjectStoreRecoveryAuthority(forkStore, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await forkAuthority.initialize();
    const forkChallenge = forkAuthority.createChallenge();
    const forkProof = await forkAuthority.issueProof(forkChallenge, claims());
    forkStore.injectObject(`${prefix}000000003-${digest("orphan")}.json`, Buffer.from("{}"));
    await expect(forkAuthority.verifyProof(forkProof, expectation(forkChallenge))).rejects.toThrow("EVENT_HISTORY_INCOMPLETE_OR_FORKED");
  });

  it("serializes concurrent authority writers with head CAS before appending events", async () => {
    const store = new CasStore();
    const authority = new ObjectStoreRecoveryAuthority(store, scope, keys.privateKey, keys.publicKey, "vibress/recovery/v1");
    await authority.initialize();
    const firstChallenge = authority.createChallenge();
    const secondChallenge = authority.createChallenge();
    const firstEpoch = randomUUID();
    const secondEpoch = randomUUID();
    const outcomes = await Promise.allSettled([
      authority.issueProof(firstChallenge, claims(initialEpoch, firstEpoch)),
      authority.issueProof(secondChallenge, claims(initialEpoch, secondEpoch)),
    ]);
    expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(result => result.status === "rejected")).toHaveLength(1);
    const winner = outcomes.find(result => result.status === "fulfilled");
    if (winner?.status !== "fulfilled") throw new Error("expected one authority winner");
    const challenge = winner.value.challenge;
    await expect(authority.verifyProof(winner.value, expectation(challenge, { previousEpoch: initialEpoch }))).resolves.toBeDefined();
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
