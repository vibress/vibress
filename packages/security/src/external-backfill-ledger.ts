import { createHash, sign, verify, type KeyObject } from "node:crypto";
import type { RecoveryAuthorityObjectStore } from "./recovery-authority";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_EVENTS = 10_000;
const MAX_EVENT_BYTES = 128 * 1024;

export interface ExternalBackfillLedgerScope {
  readonly ledgerId: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly systemIdentifier: string;
  readonly epoch: string;
}

/** Exact pre-commit admission. Row IDs and projections come from the operator's
 * locked PostgreSQL snapshot, not an API caller or restored database. */
export interface ExternalBackfillAdmission {
  readonly operationId: string;
  readonly transactionId: string;
  readonly approvalId: string;
  readonly planDigest: string;
  readonly manifestDigest: string;
  readonly physicalDigest: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly column: string;
  readonly targetValue: string;
  readonly rowIds: readonly string[];
  readonly beforeRowsDigest: string;
  readonly unchangedDataDigest: string;
  readonly expectedRowsDigest: string;
  readonly expectedReceiptDigest: string;
  readonly expectedProgressDigest: string;
  readonly previousEpoch: string;
  readonly admittedAt: string;
}

export interface ExternalBackfillCommit {
  readonly transactionId: string;
  readonly commitLsn: string;
  readonly committedAt: string;
  readonly rowsDigest: string;
  readonly receiptDigest: string;
  readonly progressDigest: string;
}

/** A corrective transaction is a new identity, never the source XID. */
export interface ExternalBackfillRepairAdmission {
  readonly repairOperationId: string;
  readonly sourceOperationId: string;
  readonly sourceTransactionId: string;
  readonly sourcePlanDigest: string;
  readonly sourceOutcomeDigest: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly systemIdentifier: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly column: string;
  readonly targetValue: string;
  readonly rowIds: readonly string[];
  readonly beforeRowsDigest: string;
  readonly unchangedDataDigest: string;
  readonly expectedRowsDigest: string;
  readonly repairPlanDigest: string;
  readonly approvalId: string;
  readonly previousEpoch: string;
  readonly freshEpoch: string;
  readonly expectedReceiptDigest: string;
  readonly expectedProgressDigest: string;
  readonly admittedAt: string;
}

export interface ExternalBackfillRepairCommit {
  readonly correctiveTransactionId: string;
  readonly commitLsn: string;
  readonly committedAt: string;
  readonly rowsDigest: string;
  readonly receiptDigest: string;
  readonly progressDigest: string;
}

type LedgerEvent =
  | { readonly version: 1; readonly sequence: 1; readonly type: "GENESIS"; readonly scope: ExternalBackfillLedgerScope }
  | { readonly version: 1; readonly sequence: number; readonly type: "BACKFILL_ADMITTED"; readonly previous: string; readonly admission: ExternalBackfillAdmission }
  | { readonly version: 1; readonly sequence: number; readonly type: "BACKFILL_COMMITTED"; readonly previous: string; readonly operationId: string; readonly commit: ExternalBackfillCommit }
  | { readonly version: 1; readonly sequence: number; readonly type: "BACKFILL_ROLLED_BACK"; readonly previous: string; readonly operationId: string; readonly evidenceDigest: string }
  | { readonly version: 1; readonly sequence: number; readonly type: "BACKFILL_REPAIR_ADMITTED"; readonly previous: string; readonly admission: ExternalBackfillRepairAdmission }
  | { readonly version: 1; readonly sequence: number; readonly type: "BACKFILL_REPAIR_COMMITTED"; readonly previous: string; readonly repairOperationId: string; readonly commit: ExternalBackfillRepairCommit };
interface LedgerHead {
  readonly version: 1;
  readonly scope: ExternalBackfillLedgerScope;
  readonly sequence: number;
  readonly eventHash: string;
  readonly revoked: boolean;
}
interface SignedHead { readonly head: LedgerHead; readonly signature: string }
export interface ExternalBackfillLedgerSnapshot {
  readonly scope: ExternalBackfillLedgerScope;
  readonly sequence: number;
  readonly head: string;
  /** Verified immutable event-chain anchors, used to validate signed restore records after a repair admission. */
  readonly history: readonly { readonly sequence: number; readonly head: string; readonly type: LedgerEvent["type"]; readonly operationId?: string }[];
  readonly revoked: boolean;
  readonly operations: readonly { readonly admission: ExternalBackfillAdmission; readonly outcome: "ADMITTED" | "COMMITTED" | "ROLLED_BACK"; readonly commit?: ExternalBackfillCommit; readonly rollbackEvidenceDigest?: string }[];
  readonly repairs: readonly { readonly admission: ExternalBackfillRepairAdmission; readonly outcome: "ADMITTED" | "COMMITTED"; readonly commit?: ExternalBackfillRepairCommit }[];
}

function fail(reason: string): never { throw new Error(`EXTERNAL_BACKFILL_LEDGER_REFUSED:${reason}`); }
function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, i) => key === expected[i]);
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) return fail("NON_CANONICAL");
  return encoded;
}
function sha(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function validTransactionId(value: unknown): boolean { return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 0xffff_ffff_ffff_ffffn; }
function scopeValid(scope: ExternalBackfillLedgerScope): boolean {
  return UUID.test(scope.ledgerId) && /^[a-z][a-z0-9_-]{1,62}$/.test(scope.installationId) &&
    /^[a-z][a-z0-9_-]{1,62}$/.test(scope.applicationId) && /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(scope.databaseName) &&
    /^\d{1,20}$/.test(scope.systemIdentifier) && UUID.test(scope.epoch);
}
function headMessage(head: LedgerHead): Buffer { return Buffer.from(stable(["VIBRESS-EXTERNAL-BACKFILL-HEAD-V1", head])); }
function eventMessage(event: LedgerEvent): Buffer { return Buffer.from(stable(["VIBRESS-EXTERNAL-BACKFILL-EVENT-V1", event])); }
function eventHash(body: Buffer): string { return sha(body); }
function validAdmission(value: unknown, scope: ExternalBackfillLedgerScope): value is ExternalBackfillAdmission {
  if (!isObject(value) || !exact(value, ["operationId", "transactionId", "approvalId", "planDigest", "manifestDigest", "physicalDigest", "tenantId", "resourceId", "column", "targetValue", "rowIds", "beforeRowsDigest", "unchangedDataDigest", "expectedRowsDigest", "expectedReceiptDigest", "expectedProgressDigest", "previousEpoch", "admittedAt"])) return false;
  const a = value;
  const rowIds = a.rowIds;
  return UUID.test(String(a.operationId)) && validTransactionId(a.transactionId) && UUID.test(String(a.approvalId)) && [a.planDigest, a.manifestDigest, a.physicalDigest, a.beforeRowsDigest, a.expectedRowsDigest, a.expectedReceiptDigest, a.expectedProgressDigest].every(x => SHA256.test(String(x))) &&
    /^[a-z][a-z0-9_-]{1,62}$/.test(String(a.tenantId)) && a.tenantId !== "pub_default" && /^[a-z][a-z0-9_]{0,62}$/.test(String(a.resourceId)) && /^[a-z][a-z0-9_]{0,62}$/.test(String(a.column)) &&
    typeof a.targetValue === "string" && a.targetValue.length <= 4096 && !a.targetValue.includes("\u0000") &&
    Array.isArray(rowIds) && rowIds.length > 0 && rowIds.length <= 100 && rowIds.every((id: unknown, i: number) => typeof id === "string" && UUID.test(id) && (i === 0 || String(rowIds[i - 1]) < id)) &&
    SHA256.test(String(a.unchangedDataDigest)) && sha(JSON.stringify(rowIds.map((id: string) => ({ id, value: JSON.stringify(a.targetValue) })))) === a.expectedRowsDigest &&
    a.previousEpoch === scope.epoch && typeof a.admittedAt === "string" && Number.isFinite(Date.parse(a.admittedAt));
}
function validCommit(value: unknown): value is ExternalBackfillCommit {
  if (!isObject(value) || !exact(value, ["transactionId", "commitLsn", "committedAt", "rowsDigest", "receiptDigest", "progressDigest"])) return false;
  return validTransactionId(value.transactionId) && /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/.test(String(value.commitLsn)) &&
    typeof value.committedAt === "string" && Number.isFinite(Date.parse(value.committedAt)) &&
    [value.rowsDigest, value.receiptDigest, value.progressDigest].every(x => SHA256.test(String(x)));
}
export function externalBackfillOutcomeDigest(admission: ExternalBackfillAdmission, commit: ExternalBackfillCommit): string {
  return sha(stable(["VIBRESS-EXTERNAL-BACKFILL-OUTCOME-V1", admission, commit]));
}
export function externalBackfillRepairAdmissionDigest(admission: ExternalBackfillRepairAdmission): string {
  return sha(stable(["VIBRESS-EXTERNAL-BACKFILL-REPAIR-ADMISSION-V1", admission]));
}
function validRepairAdmission(value: unknown, scope: ExternalBackfillLedgerScope): value is ExternalBackfillRepairAdmission {
  if (!isObject(value) || !exact(value, ["repairOperationId", "sourceOperationId", "sourceTransactionId", "sourcePlanDigest", "sourceOutcomeDigest",
    "installationId", "applicationId", "databaseName", "systemIdentifier", "tenantId", "resourceId", "column", "targetValue", "rowIds",
    "beforeRowsDigest", "unchangedDataDigest", "expectedRowsDigest", "repairPlanDigest", "approvalId", "previousEpoch", "freshEpoch",
    "expectedReceiptDigest", "expectedProgressDigest", "admittedAt"])) return false;
  const a = value;
  const rowIds = a.rowIds;
  return UUID.test(String(a.repairOperationId)) && UUID.test(String(a.sourceOperationId)) && a.repairOperationId !== a.sourceOperationId &&
    validTransactionId(a.sourceTransactionId) &&
    [a.sourcePlanDigest, a.sourceOutcomeDigest, a.beforeRowsDigest, a.unchangedDataDigest, a.expectedRowsDigest, a.repairPlanDigest,
      a.expectedReceiptDigest, a.expectedProgressDigest].every(x => SHA256.test(String(x))) && UUID.test(String(a.approvalId)) &&
    a.installationId === scope.installationId && a.applicationId === scope.applicationId && a.databaseName === scope.databaseName &&
    a.systemIdentifier === scope.systemIdentifier && a.previousEpoch === scope.epoch && UUID.test(String(a.freshEpoch)) && a.freshEpoch !== a.previousEpoch &&
    /^[a-z][a-z0-9_-]{1,62}$/.test(String(a.tenantId)) && a.tenantId !== "pub_default" &&
    /^[a-z][a-z0-9_]{0,62}$/.test(String(a.resourceId)) && /^[a-z][a-z0-9_]{0,62}$/.test(String(a.column)) &&
    typeof a.targetValue === "string" && a.targetValue.length <= 4096 && !a.targetValue.includes("\u0000") &&
    Array.isArray(rowIds) && rowIds.length > 0 && rowIds.length <= 100 && rowIds.every((id: unknown, i: number) => typeof id === "string" && UUID.test(id) && (i === 0 || String(rowIds[i - 1]) < id)) &&
    sha(JSON.stringify(rowIds.map((id: string) => ({ id, value: JSON.stringify(a.targetValue) })))) === a.expectedRowsDigest &&
    typeof a.admittedAt === "string" && Number.isFinite(Date.parse(a.admittedAt));
}
function validRepairCommit(value: unknown): value is ExternalBackfillRepairCommit {
  if (!isObject(value) || !exact(value, ["correctiveTransactionId", "commitLsn", "committedAt", "rowsDigest", "receiptDigest", "progressDigest"])) return false;
  return validTransactionId(value.correctiveTransactionId) && /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/.test(String(value.commitLsn)) &&
    typeof value.committedAt === "string" && Number.isFinite(Date.parse(value.committedAt)) &&
    [value.rowsDigest, value.receiptDigest, value.progressDigest].every(x => SHA256.test(String(x)));
}

/**
 * Object-store-backed append-only BACKFILL operation ledger. It is deliberately
 * separate from PostgreSQL backup/restore state. A head CAS is written before
 * its immutable event; if the process dies in that gap, reads fail closed and
 * callers remain fenced. No missing event or outcome is inferred here.
 */
export class ExternalBackfillLedger {
  private readonly keyId: string;
  private readonly prefix: string;
  constructor(
    private readonly store: RecoveryAuthorityObjectStore,
    private readonly scope: ExternalBackfillLedgerScope,
    private readonly privateKey: KeyObject,
    private readonly publicKey: KeyObject,
    prefix: string,
  ) {
    if (!scopeValid(scope) || privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519" ||
      publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" ||
      typeof store.readConditionalObject !== "function" || typeof store.putConditionalObject !== "function" ||
      typeof store.readVersionedObjectHistory !== "function" || typeof store.listVersionedObjectKeys !== "function" ||
      !/^[A-Za-z0-9][A-Za-z0-9/_-]{0,180}$/.test(prefix)) fail("CONFIGURATION");
    this.keyId = sha(publicKey.export({ type: "spki", format: "der" }));
    this.prefix = `${prefix.replace(/\/+$/, "")}/${scope.installationId}/${scope.ledgerId}`;
  }
  private get headKey(): string { return `${this.prefix}/head.json`; }
  private get eventPrefix(): string { return `${this.prefix}/events/`; }
  private eventKey(sequence: number, digest: string): string { return `${this.eventPrefix}${String(sequence).padStart(12, "0")}-${digest}.json`; }

  async initialize(): Promise<void> {
    if (await this.readHead()) return fail("ALREADY_INITIALIZED");
    const event: LedgerEvent = { version: 1, sequence: 1, type: "GENESIS", scope: this.scope };
    const body = Buffer.from(stable({ event, signature: sign(null, eventMessage(event), this.privateKey).toString("base64url") }));
    const hash = eventHash(body);
    const signedHead: SignedHead = { head: { version: 1, scope: this.scope, sequence: 1, eventHash: hash, revoked: false },
      signature: sign(null, headMessage({ version: 1, scope: this.scope, sequence: 1, eventHash: hash, revoked: false }), this.privateKey).toString("base64url") };
    const eventResult = await this.store.putConditionalObject({ key: this.eventKey(1, hash), body, contentType: "application/json" }, null);
    if (!eventResult.etag) return fail("GENESIS_EVENT_UNCONFIRMED");
    const headResult = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(signedHead)), contentType: "application/json" }, null);
    if (!headResult.etag) return fail("GENESIS_HEAD_UNCONFIRMED");
  }

  async snapshot(): Promise<ExternalBackfillLedgerSnapshot> {
    const current = await this.readHead();
    if (!current) return fail("NOT_INITIALIZED");
    const { head } = current;
    const keys = await this.store.listVersionedObjectKeys(this.eventPrefix, MAX_EVENTS);
    if (head.sequence > MAX_EVENTS || keys.length !== head.sequence) return fail("EVENT_HISTORY_INCOMPLETE_OR_FORKED");
    const bySequence = new Map<number, string>();
    for (const key of keys) {
      if (!key.startsWith(this.eventPrefix)) return fail("EVENT_KEY");
      const match = /^(\d{12})-([0-9a-f]{64})\.json$/.exec(key.slice(this.eventPrefix.length));
      const sequence = match ? Number(match[1]) : NaN;
      if (!match || sequence < 1 || sequence > head.sequence || bySequence.has(sequence)) return fail("EVENT_SEQUENCE_FORK");
      bySequence.set(sequence, key);
    }
    const operations = new Map<string, { admission: ExternalBackfillAdmission; outcome: "ADMITTED" | "COMMITTED" | "ROLLED_BACK"; commit?: ExternalBackfillCommit; rollbackEvidenceDigest?: string }>();
    const repairs = new Map<string, { admission: ExternalBackfillRepairAdmission; outcome: "ADMITTED" | "COMMITTED"; commit?: ExternalBackfillRepairCommit }>();
    let previous: string | null = null;
    let finalHash = "";
    const history: { sequence: number; head: string; type: LedgerEvent["type"]; operationId?: string }[] = [];
    for (let sequence = 1; sequence <= head.sequence; sequence += 1) {
      const key = bySequence.get(sequence);
      if (!key) return fail("EVENT_SEQUENCE_GAP");
      const keyMatch = /^(\d{12})-([0-9a-f]{64})\.json$/.exec(key.slice(this.eventPrefix.length));
      if (!keyMatch || keyMatch[1] !== String(sequence).padStart(12, "0")) return fail("EVENT_KEY");
      const versions = await this.store.readVersionedObjectHistory(key, MAX_EVENT_BYTES, 2);
      if (versions.length !== 1 || !versions[0]!.isLatest || versions[0]!.retentionMode !== "COMPLIANCE" ||
        versions[0]!.retainUntil.getTime() <= Date.now() || sha(versions[0]!.body) !== keyMatch[2]) return fail("EVENT_NOT_IMMUTABLE");
      const body = versions[0]!.body;
      let raw: unknown;
      try { raw = JSON.parse(body.toString("utf8")); } catch { return fail("EVENT_JSON"); }
      if (!isObject(raw) || !exact(raw, ["event", "signature"]) || !isObject(raw.event) || typeof raw.signature !== "string" ||
        !/^[A-Za-z0-9_-]{86}$/.test(raw.signature)) return fail("EVENT_SCHEMA");
      const event = raw.event as unknown as LedgerEvent;
      if (!verify(null, eventMessage(event), this.publicKey, Buffer.from(raw.signature, "base64url")) || event.version !== 1 || event.sequence !== sequence) return fail("EVENT_SIGNATURE");
      if (sequence === 1) {
        if (!exact(event as unknown as Record<string, unknown>, ["version", "sequence", "type", "scope"]) || event.type !== "GENESIS" || stable(event.scope) !== stable(this.scope)) return fail("GENESIS_MISMATCH");
      } else {
        if (!isObject(event) || event.type === "GENESIS" || event.previous !== previous) return fail("EVENT_CHAIN");
        if (event.type === "BACKFILL_ADMITTED") {
          if (!exact(event as unknown as Record<string, unknown>, ["version", "sequence", "type", "previous", "admission"]) || !validAdmission(event.admission, this.scope) || operations.has(event.admission.operationId) || [...operations.values()].some(op => op.outcome === "ADMITTED")) return fail("ADMISSION_INVALID");
          operations.set(event.admission.operationId, { admission: event.admission, outcome: "ADMITTED" });
        } else if (event.type === "BACKFILL_COMMITTED") {
          const operation = operations.get(event.operationId);
          if (!exact(event as unknown as Record<string, unknown>, ["version", "sequence", "type", "previous", "operationId", "commit"]) || !operation || operation.outcome !== "ADMITTED" || !validCommit(event.commit) ||
            event.commit.transactionId !== operation.admission.transactionId || event.commit.rowsDigest !== operation.admission.expectedRowsDigest || event.commit.receiptDigest !== operation.admission.expectedReceiptDigest || event.commit.progressDigest !== operation.admission.expectedProgressDigest) return fail("COMMIT_INVALID");
          operations.set(event.operationId, { ...operation, outcome: "COMMITTED", commit: event.commit });
        } else if (event.type === "BACKFILL_ROLLED_BACK") {
          const operation = operations.get(event.operationId);
          if (!exact(event as unknown as Record<string, unknown>, ["version", "sequence", "type", "previous", "operationId", "evidenceDigest"]) || !operation || operation.outcome !== "ADMITTED" || !SHA256.test(event.evidenceDigest)) return fail("ROLLBACK_INVALID");
          operations.set(event.operationId, { ...operation, outcome: "ROLLED_BACK", rollbackEvidenceDigest: event.evidenceDigest });
        } else if (event.type === "BACKFILL_REPAIR_ADMITTED") {
          const admission = event.admission;
          const source = isObject(admission) ? operations.get(String(admission.sourceOperationId)) : undefined;
          if (!exact(event as unknown as Record<string, unknown>, ["version", "sequence", "type", "previous", "admission"]) ||
              !validRepairAdmission(admission, this.scope) || repairs.has(admission.repairOperationId) ||
              [...operations.values()].some(op => op.outcome === "ADMITTED") || [...repairs.values()].some(repair => repair.outcome === "ADMITTED") ||
              !source || source.outcome !== "COMMITTED" || !source.commit || source.admission.planDigest !== admission.sourcePlanDigest ||
              source.commit.transactionId !== admission.sourceTransactionId || externalBackfillOutcomeDigest(source.admission, source.commit) !== admission.sourceOutcomeDigest ||
              source.admission.tenantId !== admission.tenantId || source.admission.resourceId !== admission.resourceId || source.admission.column !== admission.column ||
              source.admission.targetValue !== admission.targetValue || stable(source.admission.rowIds) !== stable(admission.rowIds) ||
              source.admission.beforeRowsDigest !== admission.beforeRowsDigest || source.admission.unchangedDataDigest !== admission.unchangedDataDigest ||
              source.admission.expectedRowsDigest !== admission.expectedRowsDigest || [...repairs.values()].some(repair => repair.admission.sourceOperationId === admission.sourceOperationId)) return fail("REPAIR_ADMISSION_INVALID");
          repairs.set(admission.repairOperationId, { admission, outcome: "ADMITTED" });
        } else if (event.type === "BACKFILL_REPAIR_COMMITTED") {
          const repair = repairs.get(event.repairOperationId);
          if (!exact(event as unknown as Record<string, unknown>, ["version", "sequence", "type", "previous", "repairOperationId", "commit"]) ||
              !repair || repair.outcome !== "ADMITTED" || !validRepairCommit(event.commit) ||
              event.commit.rowsDigest !== repair.admission.expectedRowsDigest ||
              event.commit.receiptDigest !== repair.admission.expectedReceiptDigest || event.commit.progressDigest !== repair.admission.expectedProgressDigest) return fail("REPAIR_COMMIT_INVALID");
          repairs.set(event.repairOperationId, { ...repair, outcome: "COMMITTED", commit: event.commit });
        } else return fail("EVENT_TYPE");
      }
      previous = eventHash(body);
      finalHash = previous;
      const eventOperationId = event.type === "BACKFILL_ADMITTED" ? event.admission.operationId :
        event.type === "BACKFILL_COMMITTED" || event.type === "BACKFILL_ROLLED_BACK" ? event.operationId :
        event.type === "BACKFILL_REPAIR_ADMITTED" ? event.admission.sourceOperationId :
        event.type === "BACKFILL_REPAIR_COMMITTED" ? repairs.get(event.repairOperationId)?.admission.sourceOperationId : undefined;
      history.push({ sequence, head: previous, type: event.type, ...(eventOperationId ? { operationId: eventOperationId } : {}) });
    }
    if (head.eventHash !== finalHash || head.sequence !== keys.length) return fail("HEAD_EVENT_MISMATCH");
    return Object.freeze({ scope: this.scope, sequence: head.sequence, head: head.eventHash, revoked: head.revoked,
      history: Object.freeze(history.map(item => Object.freeze(item))),
      operations: Object.freeze([...operations.values()].map(operation => Object.freeze(operation))),
      repairs: Object.freeze([...repairs.values()].map(repair => Object.freeze(repair))) });
  }

  async admit(admission: ExternalBackfillAdmission): Promise<ExternalBackfillLedgerSnapshot> {
    const snapshot = await this.snapshot();
    if (snapshot.revoked) return fail("REVOKED");
    if (!validAdmission(admission, this.scope)) return fail("ADMISSION_SCOPE");
    const pending = snapshot.operations.some(operation => operation.outcome === "ADMITTED") || snapshot.repairs.some(repair => repair.outcome === "ADMITTED");
    if (pending) return fail("OPERATION_PENDING");
    const event: LedgerEvent = { version: 1, sequence: snapshot.sequence + 1, type: "BACKFILL_ADMITTED", previous: snapshot.head, admission };
    await this.append(snapshot, event);
    return this.snapshot();
  }

  async commit(operationId: string, commit: ExternalBackfillCommit): Promise<ExternalBackfillLedgerSnapshot> {
    const snapshot = await this.snapshot();
    if (snapshot.revoked) return fail("REVOKED");
    const operation = snapshot.operations.find(item => item.admission.operationId === operationId);
    if (!operation || !validCommit(commit) || commit.transactionId !== operation.admission.transactionId ||
      commit.rowsDigest !== operation.admission.expectedRowsDigest || commit.receiptDigest !== operation.admission.expectedReceiptDigest ||
      commit.progressDigest !== operation.admission.expectedProgressDigest) return fail("COMMIT_BINDING");
    if (operation.outcome === "COMMITTED" && stable(operation.commit) === stable(commit)) return snapshot;
    if (operation.outcome !== "ADMITTED") return fail("COMMIT_BINDING");
    const event: LedgerEvent = { version: 1, sequence: snapshot.sequence + 1, type: "BACKFILL_COMMITTED", previous: snapshot.head, operationId, commit };
    await this.append(snapshot, event);
    return this.snapshot();
  }

  async rollback(operationId: string, evidenceDigest: string): Promise<ExternalBackfillLedgerSnapshot> {
    const snapshot = await this.snapshot();
    if (snapshot.revoked) return fail("REVOKED");
    if (!SHA256.test(evidenceDigest)) return fail("ROLLBACK_BINDING");
    const operation = snapshot.operations.find(item => item.admission.operationId === operationId);
    if (!operation) return fail("ROLLBACK_BINDING");
    if (operation.outcome === "ROLLED_BACK" && operation.rollbackEvidenceDigest === evidenceDigest) return snapshot;
    if (operation.outcome !== "ADMITTED") return fail("ROLLBACK_BINDING");
    const event: LedgerEvent = { version: 1, sequence: snapshot.sequence + 1, type: "BACKFILL_ROLLED_BACK", previous: snapshot.head, operationId, evidenceDigest };
    await this.append(snapshot, event);
    return this.snapshot();
  }

  async admitRepair(admission: ExternalBackfillRepairAdmission): Promise<ExternalBackfillLedgerSnapshot> {
    const snapshot = await this.snapshot();
    if (snapshot.revoked) return fail("REVOKED");
    if (!validRepairAdmission(admission, this.scope)) return fail("REPAIR_ADMISSION_SCOPE");
    const existingById = snapshot.repairs.find(repair => repair.admission.repairOperationId === admission.repairOperationId);
    if (existingById) return stable(existingById.admission) === stable(admission) ? snapshot : fail("REPAIR_ID_CONFLICT");
    if (snapshot.repairs.some(repair => repair.admission.sourceOperationId === admission.sourceOperationId)) return fail("REPAIR_ALREADY_ADMITTED");
    if (snapshot.operations.some(operation => operation.outcome === "ADMITTED") || snapshot.repairs.some(repair => repair.outcome === "ADMITTED")) return fail("OPERATION_PENDING");
    const source = snapshot.operations.find(operation => operation.admission.operationId === admission.sourceOperationId);
    if (!source || source.outcome !== "COMMITTED" || !source.commit || source.admission.planDigest !== admission.sourcePlanDigest ||
        source.commit.transactionId !== admission.sourceTransactionId || externalBackfillOutcomeDigest(source.admission, source.commit) !== admission.sourceOutcomeDigest ||
        source.admission.tenantId !== admission.tenantId || source.admission.resourceId !== admission.resourceId || source.admission.column !== admission.column ||
        source.admission.targetValue !== admission.targetValue || stable(source.admission.rowIds) !== stable(admission.rowIds) ||
        source.admission.beforeRowsDigest !== admission.beforeRowsDigest || source.admission.unchangedDataDigest !== admission.unchangedDataDigest ||
        source.admission.expectedRowsDigest !== admission.expectedRowsDigest) return fail("REPAIR_SOURCE_DIVERGENCE");
    const event: LedgerEvent = { version: 1, sequence: snapshot.sequence + 1, type: "BACKFILL_REPAIR_ADMITTED", previous: snapshot.head, admission };
    await this.append(snapshot, event);
    return this.snapshot();
  }

  async commitRepair(repairOperationId: string, commit: ExternalBackfillRepairCommit): Promise<ExternalBackfillLedgerSnapshot> {
    const snapshot = await this.snapshot();
    if (snapshot.revoked) return fail("REVOKED");
    const repair = snapshot.repairs.find(item => item.admission.repairOperationId === repairOperationId);
    if (!repair || !validRepairCommit(commit) || commit.rowsDigest !== repair.admission.expectedRowsDigest || commit.receiptDigest !== repair.admission.expectedReceiptDigest ||
        commit.progressDigest !== repair.admission.expectedProgressDigest) return fail("REPAIR_COMMIT_BINDING");
    if (repair.outcome === "COMMITTED" && stable(repair.commit) === stable(commit)) return snapshot;
    if (repair.outcome !== "ADMITTED") return fail("REPAIR_COMMIT_BINDING");
    const event: LedgerEvent = { version: 1, sequence: snapshot.sequence + 1, type: "BACKFILL_REPAIR_COMMITTED", previous: snapshot.head, repairOperationId, commit };
    await this.append(snapshot, event);
    return this.snapshot();
  }

  private async append(snapshot: ExternalBackfillLedgerSnapshot, event: LedgerEvent): Promise<void> {
    const current = await this.readHead();
    if (!current || current.etag === "" || current.head.sequence !== snapshot.sequence || current.head.eventHash !== snapshot.head || current.head.revoked) return fail("STALE_LEDGER_HEAD");
    const body = Buffer.from(stable({ event, signature: sign(null, eventMessage(event), this.privateKey).toString("base64url") }));
    const hash = eventHash(body);
    const head: LedgerHead = { version: 1, scope: this.scope, sequence: event.sequence, eventHash: hash, revoked: false };
    const signedHead: SignedHead = { head, signature: sign(null, headMessage(head), this.privateKey).toString("base64url") };
    // Only the head-CAS winner may write its event. If the process dies after
    // CAS, the missing event is detected on every subsequent read; no repair
    // or retry is inferred from the restored database.
    let headResult: { etag?: string };
    try { headResult = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(signedHead)), contentType: "application/json" }, current.etag); }
    catch { return fail("HEAD_WRITE_UNCONFIRMED"); }
    if (!headResult.etag) return fail("HEAD_WRITE_UNCONFIRMED");
    let eventResult: { etag?: string };
    try { eventResult = await this.store.putConditionalObject({ key: this.eventKey(event.sequence, hash), body, contentType: "application/json" }, null); }
    catch { return fail("EVENT_WRITE_UNCONFIRMED_FENCED"); }
    if (!eventResult.etag) return fail("EVENT_WRITE_UNCONFIRMED_FENCED");
  }

  private async readHead(): Promise<{ head: LedgerHead; etag: string } | null> {
    const versions = await this.store.readVersionedObjectHistory(this.headKey, MAX_EVENT_BYTES, 100_000);
    if (versions.length === 0) return null;
    const latest = versions.filter(version => version.isLatest);
    if (latest.length !== 1 || versions.some(version => version.retentionMode !== "COMPLIANCE" || version.retainUntil.getTime() <= Date.now())) return fail("HEAD_HISTORY");
    const parsed: SignedHead[] = [];
    for (const version of versions) {
      let raw: unknown;
      try { raw = JSON.parse(version.body.toString("utf8")); } catch { return fail("HEAD_JSON"); }
      if (!isObject(raw) || !exact(raw, ["head", "signature"]) || !isObject(raw.head) || typeof raw.signature !== "string") return fail("HEAD_SCHEMA");
      const candidate = raw.head as unknown as LedgerHead;
      if (!exact(candidate as unknown as Record<string, unknown>, ["version", "scope", "sequence", "eventHash", "revoked"]) || candidate.version !== 1 || stable(candidate.scope) !== stable(this.scope) || !Number.isSafeInteger(candidate.sequence) || candidate.sequence < 1 || !SHA256.test(candidate.eventHash) || typeof candidate.revoked !== "boolean" || !/^[A-Za-z0-9_-]{86}$/.test(raw.signature) || !verify(null, headMessage(candidate), this.publicKey, Buffer.from(raw.signature, "base64url"))) return fail("HEAD_SIGNATURE");
      parsed.push(raw as unknown as SignedHead);
    }
    const current = parsed[versions.findIndex(version => version.isLatest)];
    const maximum = Math.max(...parsed.map(value => value.head.sequence));
    const maxima = parsed.filter(value => value.head.sequence === maximum);
    if (!current || current.head.sequence !== maximum || maxima.some(value => value.head.eventHash !== current.head.eventHash || value.head.revoked !== current.head.revoked)) return fail("HEAD_ROLLBACK_OR_FORK");
    const etag = latest[0]!.etag;
    const keys = await this.store.listVersionedObjectKeys(this.eventPrefix, MAX_EVENTS);
    const event = await this.store.readConditionalObject(this.eventKey(current.head.sequence, current.head.eventHash), MAX_EVENT_BYTES);
    if (!event || sha(event.body) !== current.head.eventHash || keys.length < current.head.sequence) return fail("HEAD_EVENT_UNAVAILABLE");
    return { head: current.head, etag };
  }
}
