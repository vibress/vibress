import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ExternalBackfillLedger, externalBackfillOutcomeDigest, type ExternalBackfillLedgerScope, type RecoveryAuthorityObjectStore } from "../index";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

class MemoryLedgerStore implements RecoveryAuthorityObjectStore {
  readonly objects = new Map<string, { body: Buffer; etag: string }>();
  readonly history = new Map<string, Array<{ body: Buffer; etag: string }>>();
  latest = new Map<string, number>();
  failEventWrite = false;
  loseEventAckAfterWrite = false;
  async readConditionalObject(key: string, maxBytes: number) {
    const value = this.objects.get(key);
    if (!value) return null;
    if (value.body.length > maxBytes) throw Error("over bound");
    return { body: Buffer.from(value.body), etag: value.etag };
  }
  async putConditionalObject(input: { key: string; body: Buffer }, expectedEtag: string | null) {
    if (this.failEventWrite && input.key.includes("/events/")) {
      this.failEventWrite = false;
      throw Error("simulated event write loss");
    }
    const current = this.objects.get(input.key);
    if (expectedEtag === null ? current !== undefined : current?.etag !== expectedEtag) throw Error("CAS conflict");
    const value = { body: Buffer.from(input.body), etag: sha(input.body) };
    this.objects.set(input.key, value);
    const versions = [...(this.history.get(input.key) ?? []), value];
    this.history.set(input.key, versions);
    this.latest.set(input.key, versions.length - 1);
    if (this.loseEventAckAfterWrite && input.key.includes("/events/")) {
      this.loseEventAckAfterWrite = false;
      throw Error("simulated event acknowledgement loss after durable write");
    }
    return { etag: value.etag };
  }
  async readVersionedObjectHistory(key: string, maxBytes: number, maxVersions: number) {
    const versions = this.history.get(key) ?? [];
    if (versions.length > maxVersions || versions.some(version => version.body.length > maxBytes)) throw Error("history bound");
    return versions.map((version, index) => ({ ...version, versionId: `${index}`, isLatest: index === this.latest.get(key),
      retainUntil: new Date(Date.now() + 3650 * 24 * 60 * 60_000), retentionMode: "COMPLIANCE" as const }));
  }
  async listVersionedObjectKeys(prefix: string, maxKeys: number) {
    const keys = [...this.history.keys()].filter(key => key.startsWith(prefix)).sort();
    if (keys.length > maxKeys) throw Error("key bound");
    return keys;
  }
}

const keyPair = generateKeyPairSync("ed25519");
const scope: ExternalBackfillLedgerScope = {
  ledgerId: randomUUID(), installationId: "install_a", applicationId: "crm_app", databaseName: "vibress_s03_recovery_a",
  systemIdentifier: "7462947215531099123", epoch: randomUUID(),
};
const digest = (name: string) => sha(name);
const rowIds = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const targetValue = "https://example.test";
const expectedRowsDigest = sha(JSON.stringify(rowIds.map(id => ({ id, value: JSON.stringify(targetValue) }))));
const admission = (operationId = randomUUID()) => ({
  operationId, transactionId: "741", approvalId: randomUUID(), planDigest: digest("canonical-plan"), manifestDigest: digest("manifest"),
  physicalDigest: digest("physical-catalog"), tenantId: "tenant_a", resourceId: "customers", column: "website", targetValue,
  rowIds, beforeRowsDigest: digest("before"), unchangedDataDigest: digest("unchanged"), expectedRowsDigest, expectedReceiptDigest: digest("receipt"),
  expectedProgressDigest: digest("progress"), previousEpoch: scope.epoch, admittedAt: new Date().toISOString(),
});
const commit = () => ({ transactionId: "741", commitLsn: "0/16B6C50", committedAt: new Date().toISOString(),
  rowsDigest: expectedRowsDigest, receiptDigest: digest("receipt"), progressDigest: digest("progress") });
const ledger = (store: MemoryLedgerStore, prefix = "m03/backfill") => new ExternalBackfillLedger(store, scope, keyPair.privateKey, keyPair.publicKey, prefix);

describe("external BACKFILL operation ledger", () => {
  it("persists exact admission and outcome independently and verifies after reconstruction", async () => {
    const store = new MemoryLedgerStore();
    const writer = ledger(store);
    await writer.initialize();
    const admitted = await writer.admit(admission());
    expect(admitted.operations[0]?.outcome).toBe("ADMITTED");
    const committed = await writer.commit(admitted.operations[0]!.admission.operationId, commit());
    expect(committed.operations[0]).toMatchObject({ outcome: "COMMITTED", commit: { transactionId: "741", commitLsn: "0/16B6C50" } });
    const restarted = ledger(store);
    await expect(restarted.snapshot()).resolves.toMatchObject({ sequence: 3, head: committed.head,
      history: [{ sequence: 1 }, { sequence: 2 }, { sequence: 3, head: committed.head }], operations: [{ outcome: "COMMITTED" }] });
  });

  it("admits one xid8-precise repair only for the exact committed source outcome and replays it idempotently", async () => {
    const store = new MemoryLedgerStore();
    const authority = ledger(store);
    await authority.initialize();
    const source = admission();
    const sourceCommit = commit();
    await authority.admit(source);
    await authority.commit(source.operationId, sourceCommit);
    const repairOperationId = randomUUID();
    const repairPlanDigest = digest("corrective-plan");
    const approvalId = randomUUID();
    const repairAdmission = {
      repairOperationId, sourceOperationId: source.operationId, sourceTransactionId: sourceCommit.transactionId,
      sourcePlanDigest: source.planDigest, sourceOutcomeDigest: externalBackfillOutcomeDigest(source, sourceCommit),
      installationId: scope.installationId, applicationId: scope.applicationId, databaseName: scope.databaseName,
      systemIdentifier: scope.systemIdentifier, tenantId: source.tenantId, resourceId: source.resourceId, column: source.column,
      targetValue: source.targetValue, rowIds: source.rowIds, beforeRowsDigest: source.beforeRowsDigest,
      unchangedDataDigest: source.unchangedDataDigest, expectedRowsDigest: source.expectedRowsDigest,
      repairPlanDigest, approvalId, previousEpoch: scope.epoch, freshEpoch: randomUUID(),
      expectedReceiptDigest: digest("repair-receipt"),
      expectedProgressDigest: digest("repair-progress"), admittedAt: new Date().toISOString(),
    };
    store.loseEventAckAfterWrite = true;
    await expect(authority.admitRepair(repairAdmission)).rejects.toThrow("EVENT_WRITE_UNCONFIRMED_FENCED");
    const admitted = await ledger(store).snapshot();
    expect(admitted.repairs).toMatchObject([{ outcome: "ADMITTED", admission: { repairOperationId, sourceOperationId: source.operationId,
      sourceTransactionId: "741", repairPlanDigest } }]);
    expect((await authority.admitRepair(repairAdmission)).sequence).toBe(admitted.sequence);
    await expect(authority.admitRepair({ ...repairAdmission, repairPlanDigest: digest("substituted") })).rejects.toThrow("REPAIR_ID_CONFLICT");
    await expect(authority.admitRepair({ ...repairAdmission, repairOperationId: randomUUID() })).rejects.toThrow("REPAIR_ALREADY_ADMITTED");
    const repairCommit = { correctiveTransactionId: sourceCommit.transactionId, commitLsn: "0/16B6C51",
      committedAt: new Date().toISOString(), rowsDigest: repairAdmission.expectedRowsDigest,
      receiptDigest: repairAdmission.expectedReceiptDigest, progressDigest: repairAdmission.expectedProgressDigest };
    const committed = await authority.commitRepair(repairOperationId, repairCommit);
    expect(committed.repairs).toMatchObject([{ outcome: "COMMITTED", commit: repairCommit }]);
    await expect(authority.commitRepair(repairOperationId, repairCommit)).resolves.toMatchObject({ head: committed.head, sequence: committed.sequence });
    await expect(authority.commitRepair(repairOperationId, { ...repairCommit, correctiveTransactionId: "18446744073709551616" })).rejects.toThrow("REPAIR_COMMIT_BINDING");
    expect((await ledger(store).snapshot()).repairs[0]?.outcome).toBe("COMMITTED");
  });

  it("rejects cross-installation, malformed xid8, and source database/ledger divergence", async () => {
    const store = new MemoryLedgerStore();
    const authority = ledger(store);
    await authority.initialize();
    const source = admission();
    const sourceCommit = commit();
    await authority.admit(source);
    await authority.commit(source.operationId, sourceCommit);
    const base = {
      repairOperationId: randomUUID(), sourceOperationId: source.operationId, sourceTransactionId: sourceCommit.transactionId,
      sourcePlanDigest: source.planDigest, sourceOutcomeDigest: externalBackfillOutcomeDigest(source, sourceCommit),
      installationId: scope.installationId, applicationId: scope.applicationId, databaseName: scope.databaseName,
      systemIdentifier: scope.systemIdentifier, tenantId: source.tenantId, resourceId: source.resourceId, column: source.column,
      targetValue: source.targetValue, rowIds: source.rowIds, beforeRowsDigest: source.beforeRowsDigest,
      unchangedDataDigest: source.unchangedDataDigest, expectedRowsDigest: source.expectedRowsDigest,
      repairPlanDigest: digest("repair-plan"), approvalId: randomUUID(), previousEpoch: scope.epoch, freshEpoch: randomUUID(),
      expectedReceiptDigest: digest("repair-receipt"),
      expectedProgressDigest: digest("repair-progress"), admittedAt: new Date().toISOString(),
    };
    await expect(authority.admitRepair({ ...base, installationId: "other_install" })).rejects.toThrow("REPAIR_ADMISSION_SCOPE");
    await expect(authority.admitRepair({ ...base, sourceTransactionId: "18446744073709551616" })).rejects.toThrow("REPAIR_ADMISSION_SCOPE");
    await expect(authority.admitRepair({ ...base, sourceOutcomeDigest: digest("database-ledger-divergence") })).rejects.toThrow("REPAIR_SOURCE_DIVERGENCE");
    expect((await authority.snapshot()).repairs).toHaveLength(0);
  });

  it("refuses concurrent pending operations, substituted outcomes, and unsorted row identities", async () => {
    const store = new MemoryLedgerStore();
    const authority = ledger(store);
    await authority.initialize();
    const first = await authority.admit(admission());
    await expect(authority.admit(admission())).rejects.toThrow("OPERATION_PENDING");
    await expect(authority.commit(first.operations[0]!.admission.operationId, { ...commit(), rowsDigest: digest("other") })).rejects.toThrow("COMMIT_BINDING");
    await expect(authority.commit(first.operations[0]!.admission.operationId, { ...commit(), transactionId: "742" })).rejects.toThrow("COMMIT_BINDING");
    await expect(authority.admit({ ...admission(), rowIds: ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000001"] })).rejects.toThrow("ADMISSION_SCOPE");
    await expect(authority.admit({ ...admission(), transactionId: "18446744073709551616" })).rejects.toThrow("ADMISSION_SCOPE");
    await expect(authority.admit({ ...admission(), transactionId: "18446744073709551615" })).rejects.toThrow("OPERATION_PENDING");
    expect((await authority.snapshot()).operations[0]?.outcome).toBe("ADMITTED");
  });

  it("admits only one concurrent writer without persisting a losing event fork", async () => {
    const store = new MemoryLedgerStore();
    const authority = ledger(store);
    await authority.initialize();
    const results = await Promise.allSettled([authority.admit(admission()), authority.admit(admission())]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await authority.snapshot()).operations).toHaveLength(1);
  });

  it("keeps an admission authoritative when the event persisted but its acknowledgment was lost", async () => {
    const store = new MemoryLedgerStore();
    const authority = ledger(store);
    await authority.initialize();
    store.loseEventAckAfterWrite = true;
    await expect(authority.admit(admission())).rejects.toThrow("EVENT_WRITE_UNCONFIRMED_FENCED");
    expect((await authority.snapshot()).operations[0]?.outcome).toBe("ADMITTED");
    await expect(authority.admit(admission())).rejects.toThrow("OPERATION_PENDING");
  });

  it("leaves the ledger fenced after the head CAS succeeds but immutable event persistence fails", async () => {
    const store = new MemoryLedgerStore();
    const authority = ledger(store);
    await authority.initialize();
    store.failEventWrite = true;
    await expect(authority.admit(admission())).rejects.toThrow("EVENT_WRITE_UNCONFIRMED_FENCED");
    await expect(authority.snapshot()).rejects.toThrow("HEAD_EVENT_UNAVAILABLE");
  });

  it("refuses an orphaned event rather than reconstructing missing history", async () => {
    const store = new MemoryLedgerStore();
    const authority = ledger(store);
    await authority.initialize();
    const prefix = `m03/backfill/${scope.installationId}/${scope.ledgerId}/events/`;
    const orphan = { version: 1, sequence: 2, type: "BACKFILL_ADMITTED", previous: digest("not-head"), admission: admission() };
    store.objects.set(`${prefix}000000000002-${digest("orphan")}.json`, { body: Buffer.from("{}"), etag: digest("orphan") });
    store.history.set(`${prefix}000000000002-${digest("orphan")}.json`, [{ body: Buffer.from(JSON.stringify(orphan)), etag: digest("orphan") }]);
    store.latest.set(`${prefix}000000000002-${digest("orphan")}.json`, 0);
    await expect(authority.snapshot()).rejects.toThrow("EVENT_HISTORY_INCOMPLETE_OR_FORKED");
  });

  it("requires the separately provisioned external ledger rather than auto-initializing on read", async () => {
    await expect(ledger(new MemoryLedgerStore()).snapshot()).rejects.toThrow("NOT_INITIALIZED");
  });
});
