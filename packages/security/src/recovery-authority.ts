import { createHash, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import type { NonRewindableIamAuthority, NonRewindableOidcApprovalRecord } from "./non-rewindable-iam-authority";
import {
  verifyAndConsumeOidcOperationApproval,
  type LiveOidcActorVerifier,
  type OidcApprovalVerificationKey,
  type OidcOperationActor,
} from "./oidc-operation-approval";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const IDENT = /^[a-z][a-z0-9_-]{1,62}$/;
const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PG_LSN = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/;
const MAX_PROOF_AGE_MS = 5 * 60_000;
const MAX_OBJECT_BYTES = 128 * 1024;
const MAX_AUTHORITY_EVENTS = 10_000;

/** Minimal capability contract implemented by the supported S3 storage adapter. */
export interface RecoveryAuthorityObjectStore {
  readConditionalObject(key: string, maxBytes: number): Promise<{ body: Buffer; etag: string } | null>;
  putConditionalObject(input: { key: string; body: Buffer; contentType?: string; contentLength?: number }, expectedEtag: string | null): Promise<{ etag?: string }>;
  readVersionedObjectHistory(key: string, maxBytes: number, maxVersions: number): Promise<Array<{ body: Buffer; etag: string; versionId: string; isLatest: boolean; retainUntil: Date; retentionMode: "GOVERNANCE" | "COMPLIANCE" }>>;
  listVersionedObjectKeys(prefix: string, maxKeys: number): Promise<string[]>;
}

export interface RecoveryDatabaseIdentity {
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly databaseOid: string;
  readonly systemIdentifier: string;
  readonly postgresMajor: 16;
}
export interface RecoveryTimelineParent {
  readonly timeline: number;
  readonly parentTimeline: number;
  readonly forkLsn: string;
  readonly historyDigest: string;
}
export interface RecoveryProofClaims {
  readonly version: 1;
  readonly issuerId: string;
  readonly keyId: string;
  readonly challenge: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly authoritySequence: number;
  readonly authorityHead: string;
  readonly identity: RecoveryDatabaseIdentity;
  readonly backup: {
    readonly backupId: string;
    readonly sha256: string;
    readonly sourceSystemIdentifier: string;
    readonly sourceTimeline: number;
    readonly checkpointLsn: string;
  };
  readonly restore: {
    readonly targetName: string;
    readonly targetLsn: string;
    readonly targetTime: string;
    readonly restoredTimeline: number;
    readonly replayedToLsn: string;
    readonly ancestry: readonly RecoveryTimelineParent[];
    readonly ancestryDigest: string;
  };
  readonly ledger: {
    readonly ledgerId: string;
    readonly sequence: number;
    readonly head: string;
  };
  readonly operation: {
    readonly operationId: string;
    readonly manifestDigest: string;
    readonly planDigest: string;
    readonly tenantId: string;
    readonly resourceId: string;
    readonly column: string;
    readonly expectedRowsDigest: string;
    readonly receiptDigest: string;
    readonly progressDigest: string;
    readonly previousEpoch: string;
    readonly freshEpoch: string;
  };
}
export interface SignedRecoveryProof extends RecoveryProofClaims {
  readonly signature: string;
}
export type RecoveryProofInput = Omit<RecoveryProofClaims, "version" | "issuerId" | "keyId" | "challenge" | "issuedAt" | "expiresAt" | "authoritySequence" | "authorityHead">;
export interface RestoreControllerObservation {
  readonly version: 1;
  readonly controllerId: string;
  readonly challenge: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly claims: RecoveryProofInput;
  readonly backupVerification: { readonly verifier: "pg_verifybackup"; readonly succeeded: true; readonly manifestSha256: string };
  readonly restoreVerification: {
    readonly databaseName: string; readonly databaseOid: string; readonly systemIdentifier: string;
    readonly timeline: number; readonly isInRecovery: false; readonly replayedToLsn: string;
    readonly targetName: string; readonly targetLsn: string;
  };
  readonly ledgerVerification: {
    readonly ledgerId: string; readonly sequence: number; readonly head: string; readonly operationId: string;
    readonly planDigest: string; readonly expectedRowsDigest: string; readonly receiptDigest: string; readonly progressDigest: string;
  };
  readonly signature: string;
}
export interface RecoveryAuthorityScope {
  readonly identity: RecoveryDatabaseIdentity;
  readonly issuerId: string;
  readonly keyId: string;
  readonly ledgerId: string;
  readonly initialEpoch: string;
  readonly restoreControllerKeyId?: string;
}
export interface RecoveryProofExpectation {
  readonly challenge: string;
  readonly identity: RecoveryDatabaseIdentity;
  readonly backupId: string;
  readonly restoreTargetName: string;
  readonly restoredTimeline: number;
  readonly ledgerId: string;
  readonly ledgerSequence: number;
  readonly ledgerHead: string;
  readonly operationId: string;
  readonly manifestDigest: string;
  readonly planDigest: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly column: string;
  readonly expectedRowsDigest: string;
  readonly receiptDigest: string;
  readonly progressDigest: string;
  readonly previousEpoch: string;
  readonly now?: number;
}

export type RecoveryProtocolState = "ACTIVE" | "RECOVERY_PENDING" | "REPAIR_PREPARED" | "COMMIT_RECONCILIATION" | "FENCED";

export interface PendingRecoveryOperation {
  readonly state: Exclude<RecoveryProtocolState, "ACTIVE">;
  /** Original BACKFILL operation identity bound by the restore proof. */
  readonly operationId: string;
  readonly challenge: string;
  readonly previousEpoch: string;
  readonly freshEpoch: string;
  readonly proofHash: string;
  readonly planDigest: string;
  readonly repairOperationId: string | null;
  readonly repairPlanDigest: string | null;
  readonly repairAdmissionDigest: string | null;
  readonly repairRowsDigest: string | null;
  readonly repairReceiptDigest: string | null;
  readonly repairProgressDigest: string | null;
  readonly approvalId: string | null;
  readonly transactionId: string | null;
}

export interface RecoveryAuthorityState {
  readonly state: RecoveryProtocolState;
  readonly activeEpoch: string;
  readonly pending: PendingRecoveryOperation | null;
  readonly revoked: boolean;
}

export interface VerifiedRecoveryCommitEvidence {
  readonly version: 1;
  readonly identity: RecoveryDatabaseIdentity;
  readonly sourceOperationId: string;
  readonly repairOperationId: string;
  readonly transactionId: string;
  readonly planDigest: string;
  readonly rowsDigest: string;
  readonly receiptDigest: string;
  readonly progressDigest: string;
  readonly approvalId: string;
  readonly repairAdmissionDigest: string;
  readonly ledger: { readonly ledgerId: string; readonly sequence: number; readonly head: string; readonly operationId: string; readonly outcome: "COMMITTED" };
  readonly databaseJournalDigest: string;
}

interface AuthorityHead {
  readonly version: 1;
  readonly issuerId: string;
  readonly keyId: string;
  readonly ledgerId: string;
  readonly identity: RecoveryDatabaseIdentity;
  readonly sequence: number;
  readonly eventHash: string;
  readonly activeEpoch: string;
  readonly latestProofHash: string | null;
  readonly revoked: boolean;
  /** Missing only on legacy v1 heads; interpreted as ACTIVE with no pending operation. */
  readonly protocolState?: RecoveryProtocolState;
  readonly pendingRecovery?: PendingRecoveryOperation | null;
  readonly activatedEvidenceDigest?: string | null;
}
interface SignedHead { readonly value: AuthorityHead; readonly signature: string }

function fail(reason: string): never { throw new Error(`RECOVERY_AUTHORITY_REFUSED:${reason}`); }
function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) fail("NON_CANONICAL_VALUE");
  return encoded;
}
function sha(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
export function recoveryTimelineAncestryDigest(ancestry: readonly RecoveryTimelineParent[]): string {
  return sha(stable(ancestry.map(item => ({ forkLsn: item.forkLsn, historyDigest: item.historyDigest,
    parentTimeline: item.parentTimeline, timeline: item.timeline }))));
}
function validLsn(value: unknown): value is string { return typeof value === "string" && PG_LSN.test(value); }
function lsn(value: string): bigint { const [hi, lo] = value.split("/"); return (BigInt(`0x${hi}`) << 32n) | BigInt(`0x${lo}`); }
function validTimeline(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 0xffff_ffff; }
function validIdentity(raw: unknown): raw is RecoveryDatabaseIdentity {
  if (!isObject(raw) || !exactKeys(raw, ["installationId","applicationId","databaseName","databaseOid","systemIdentifier","postgresMajor"])) return false;
  return SCOPE_ID.test(String(raw.installationId)) && SCOPE_ID.test(String(raw.applicationId)) &&
    typeof raw.databaseName === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(raw.databaseName) &&
    typeof raw.databaseOid === "string" && /^\d{1,10}$/.test(raw.databaseOid) &&
    typeof raw.systemIdentifier === "string" && /^\d{1,20}$/.test(raw.systemIdentifier) && raw.postgresMajor === 16;
}
function sameIdentity(a: RecoveryDatabaseIdentity, b: RecoveryDatabaseIdentity): boolean { return stable(a) === stable(b); }
function validPendingRecovery(raw: unknown): raw is PendingRecoveryOperation {
  if (!isObject(raw) || !exactKeys(raw, ["state", "operationId", "challenge", "previousEpoch", "freshEpoch", "proofHash", "planDigest", "repairOperationId", "repairPlanDigest", "repairAdmissionDigest", "repairRowsDigest", "repairReceiptDigest", "repairProgressDigest", "approvalId", "transactionId"])) return false;
  return ["RECOVERY_PENDING", "REPAIR_PREPARED", "COMMIT_RECONCILIATION", "FENCED"].includes(String(raw.state)) &&
    UUID.test(String(raw.operationId)) && UUID.test(String(raw.challenge)) && UUID.test(String(raw.previousEpoch)) && UUID.test(String(raw.freshEpoch)) &&
    raw.previousEpoch !== raw.freshEpoch && SHA256.test(String(raw.proofHash)) && SHA256.test(String(raw.planDigest)) &&
    (raw.repairOperationId === null || UUID.test(String(raw.repairOperationId))) &&
    (raw.repairPlanDigest === null || SHA256.test(String(raw.repairPlanDigest))) &&
    (raw.repairAdmissionDigest === null || SHA256.test(String(raw.repairAdmissionDigest))) &&
    (raw.repairRowsDigest === null || SHA256.test(String(raw.repairRowsDigest))) &&
    (raw.repairReceiptDigest === null || SHA256.test(String(raw.repairReceiptDigest))) &&
    (raw.repairProgressDigest === null || SHA256.test(String(raw.repairProgressDigest))) &&
    (raw.approvalId === null || UUID.test(String(raw.approvalId))) &&
    (raw.transactionId === null || (typeof raw.transactionId === "string" && /^(0|[1-9][0-9]{0,19})$/.test(raw.transactionId) && BigInt(raw.transactionId) <= 0xffff_ffff_ffff_ffffn));
}
function validClaims(raw: unknown): raw is RecoveryProofClaims {
  if (!isObject(raw) || !exactKeys(raw, ["version","issuerId","keyId","challenge","issuedAt","expiresAt","authoritySequence","authorityHead","identity","backup","restore","ledger","operation"]) || raw.version !== 1 || typeof raw.issuerId !== "string" || !IDENT.test(raw.issuerId) ||
      typeof raw.keyId !== "string" || !SHA256.test(raw.keyId) || typeof raw.challenge !== "string" || !UUID.test(raw.challenge) ||
      !Number.isSafeInteger(raw.issuedAt) || !Number.isSafeInteger(raw.expiresAt) ||
      !Number.isSafeInteger(raw.authoritySequence) || (raw.authoritySequence as number) < 2 || !SHA256.test(String(raw.authorityHead)) ||
      !validIdentity(raw.identity) || !isObject(raw.backup) || !isObject(raw.restore) || !isObject(raw.ledger) || !isObject(raw.operation)) return false;
  const b = raw.backup, r = raw.restore, l = raw.ledger, o = raw.operation;
  if (!exactKeys(b, ["backupId","sha256","sourceSystemIdentifier","sourceTimeline","checkpointLsn"]) ||
      !exactKeys(r, ["targetName","targetLsn","targetTime","restoredTimeline","replayedToLsn","ancestry","ancestryDigest"]) ||
      !exactKeys(l, ["ledgerId","sequence","head"]) ||
      !exactKeys(o, ["operationId","manifestDigest","planDigest","tenantId","resourceId","column","expectedRowsDigest","receiptDigest","progressDigest","previousEpoch","freshEpoch"]) ||
      typeof b.backupId !== "string" || !UUID.test(b.backupId) || !SHA256.test(String(b.sha256)) ||
      b.sourceSystemIdentifier !== raw.identity.systemIdentifier || !validTimeline(b.sourceTimeline) || !validLsn(b.checkpointLsn) ||
      typeof r.targetName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(r.targetName) || !validLsn(r.targetLsn) ||
      typeof r.targetTime !== "string" || !Number.isFinite(Date.parse(r.targetTime)) || !validTimeline(r.restoredTimeline) ||
      !validLsn(r.replayedToLsn) || lsn(r.targetLsn) > lsn(r.replayedToLsn) || !Array.isArray(r.ancestry) || r.ancestry.length > 32 ||
      !SHA256.test(String(r.ancestryDigest)) || !UUID.test(String(l.ledgerId)) || !Number.isSafeInteger(l.sequence) ||
      (l.sequence as number) < 1 || !SHA256.test(String(l.head)) || !UUID.test(String(o.operationId)) ||
      !SHA256.test(String(o.manifestDigest)) || !SHA256.test(String(o.planDigest)) || !SCOPE_ID.test(String(o.tenantId)) ||
      o.tenantId === "pub_default" || !SCOPE_ID.test(String(o.resourceId)) || !/^[a-z_][a-z0-9_]{0,62}$/.test(String(o.column)) ||
      !SHA256.test(String(o.expectedRowsDigest)) || !SHA256.test(String(o.receiptDigest)) || !SHA256.test(String(o.progressDigest)) ||
      !UUID.test(String(o.previousEpoch)) || !UUID.test(String(o.freshEpoch)) || o.previousEpoch === o.freshEpoch) return false;
  let parent = b.sourceTimeline;
  for (const item of r.ancestry) {
    if (!isObject(item) || !exactKeys(item, ["timeline","parentTimeline","forkLsn","historyDigest"]) || !validTimeline(item.timeline) || !validTimeline(item.parentTimeline) ||
        item.parentTimeline !== parent || item.timeline <= parent || !validLsn(item.forkLsn) || !SHA256.test(String(item.historyDigest))) return false;
    parent = item.timeline;
  }
  if (parent !== r.restoredTimeline || r.restoredTimeline < b.sourceTimeline || !r.ancestry.length && r.restoredTimeline !== b.sourceTimeline ||
      recoveryTimelineAncestryDigest(r.ancestry as RecoveryTimelineParent[]) !== r.ancestryDigest) return false;
  return true;
}
function claimsForSigning(claims: RecoveryProofClaims): RecoveryProofClaims {
  return {
    version: 1, issuerId: claims.issuerId, keyId: claims.keyId, challenge: claims.challenge,
    issuedAt: claims.issuedAt, expiresAt: claims.expiresAt, authoritySequence: claims.authoritySequence,
    authorityHead: claims.authorityHead, identity: { ...claims.identity },
    backup: { ...claims.backup }, restore: { ...claims.restore, ancestry: claims.restore.ancestry.map(x => ({ ...x })) },
    ledger: { ...claims.ledger }, operation: { ...claims.operation },
  };
}
function proofMessage(claims: RecoveryProofClaims): Buffer { return Buffer.from(stable(["VIBRESS-TRUSTED-RECOVERY-PROOF-V1", claimsForSigning(claims)])); }
function headMessage(head: AuthorityHead): Buffer { return Buffer.from(stable(["VIBRESS-RECOVERY-AUTHORITY-HEAD-V1", head])); }
function controllerMessage(observation: Omit<RestoreControllerObservation, "signature">): Buffer {
  return Buffer.from(stable(["VIBRESS-TRUSTED-RESTORE-CONTROLLER-OBSERVATION-V1", observation]));
}
export function signRestoreControllerObservation(
  observation: Omit<RestoreControllerObservation, "signature">,
  privateKey: KeyObject,
): RestoreControllerObservation {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") fail("CONTROLLER_SIGNING_KEY");
  return { ...observation, signature: sign(null, controllerMessage(observation), privateKey).toString("base64url") };
}
function proofHash(proof: SignedRecoveryProof): string { return sha(Buffer.concat([proofMessage(proof), Buffer.from(proof.signature)])); }
function signHead(value: AuthorityHead, key: KeyObject): SignedHead { return { value, signature: sign(null, headMessage(value), key).toString("base64url") }; }
function validateHead(value: unknown, publicKey: KeyObject, scope: RecoveryAuthorityScope): value is SignedHead {
  if (!isObject(value) || !exactKeys(value, ["value","signature"]) || !isObject(value.value) || typeof value.signature !== "string") return false;
  const h = value.value;
  const legacy = exactKeys(h, ["version","issuerId","keyId","ledgerId","identity","sequence","eventHash","activeEpoch","latestProofHash","revoked"]);
  const current = exactKeys(h, ["version","issuerId","keyId","ledgerId","identity","sequence","eventHash","activeEpoch","latestProofHash","revoked","protocolState","pendingRecovery"]);
  const currentWithReconciliation = exactKeys(h, ["version","issuerId","keyId","ledgerId","identity","sequence","eventHash","activeEpoch","latestProofHash","revoked","protocolState","pendingRecovery","activatedEvidenceDigest"]);
  const stateValid = legacy || (current || currentWithReconciliation) && ["ACTIVE", "RECOVERY_PENDING", "REPAIR_PREPARED", "COMMIT_RECONCILIATION", "FENCED"].includes(String(h.protocolState)) &&
    (h.pendingRecovery === null || validPendingRecovery(h.pendingRecovery)) &&
    ((h.protocolState === "ACTIVE" && h.pendingRecovery === null) || (h.protocolState !== "ACTIVE" && h.pendingRecovery !== null && h.pendingRecovery.state === h.protocolState) ||
      (h.protocolState === "FENCED" && h.revoked === true && h.pendingRecovery === null));
  return stateValid && h.version === 1 && h.issuerId === scope.issuerId && h.keyId === scope.keyId && h.ledgerId === scope.ledgerId &&
    validIdentity(h.identity) && sameIdentity(h.identity, scope.identity) && Number.isSafeInteger(h.sequence) && (h.sequence as number) >= 1 &&
    SHA256.test(String(h.eventHash)) && UUID.test(String(h.activeEpoch)) &&
    (h.latestProofHash === null || SHA256.test(String(h.latestProofHash))) && typeof h.revoked === "boolean" &&
    (h.activatedEvidenceDigest === undefined || h.activatedEvidenceDigest === null || SHA256.test(String(h.activatedEvidenceDigest))) &&
    /^[A-Za-z0-9_-]{86}$/.test(value.signature) && verify(null, headMessage(h as unknown as AuthorityHead), publicKey, Buffer.from(value.signature, "base64url"));
}

/**
 * S3-compatible CAS authority. The object store and its credentials are outside
 * the target PostgreSQL backup/restore boundary. For rollback resistance across
 * host/object-store administration, operators must use a separately administered,
 * versioned bucket with retention/object-lock and protected signing keys. A plain
 * signature or a colocated restorable volume is not an independent trust anchor.
 * Missing provider, CAS conflict, malformed state, or uncertainty is fail-closed.
 */
export class ObjectStoreRecoveryAuthority {
  private readonly publicKey: KeyObject;
  readonly keyId: string;
  private readonly prefix: string;
  constructor(
    private readonly store: RecoveryAuthorityObjectStore,
    private readonly scope: RecoveryAuthorityScope,
    private readonly privateKey: KeyObject,
    publicKey: KeyObject,
    prefix: string,
    private readonly restoreControllerPublicKey?: KeyObject,
  ) {
    if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519" ||
        publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" ||
        typeof store.readConditionalObject !== "function" || typeof store.putConditionalObject !== "function" ||
        typeof store.readVersionedObjectHistory !== "function" || typeof store.listVersionedObjectKeys !== "function" ||
        !validIdentity(scope.identity) || !IDENT.test(scope.issuerId) || !UUID.test(scope.ledgerId) ||
        !UUID.test(scope.initialEpoch) || !/^[A-Za-z0-9][A-Za-z0-9/_-]{0,180}$/.test(prefix)) fail("CONFIGURATION");
    this.publicKey = publicKey;
    this.keyId = sha(publicKey.export({ type: "spki", format: "der" }));
    if (scope.keyId !== this.keyId) fail("PINNED_KEY_ID");
    if (restoreControllerPublicKey && (restoreControllerPublicKey.type !== "public" || restoreControllerPublicKey.asymmetricKeyType !== "ed25519" ||
        scope.restoreControllerKeyId !== sha(restoreControllerPublicKey.export({ type: "spki", format: "der" })))) fail("PINNED_CONTROLLER_KEY_ID");
    this.prefix = prefix.replace(/\/+$/, "");
  }
  private get headKey(): string { return `${this.prefix}/${this.scope.identity.installationId}/head.json`; }
  private get eventPrefix(): string { return `${this.prefix}/${this.scope.identity.installationId}/events/`; }
  private eventKey(sequence: number, digest: string): string { return `${this.eventPrefix}${String(sequence).padStart(12,"0")}-${digest}.json`; }
  private async verifyEventHistory(head: AuthorityHead): Promise<void> {
    if (head.sequence > MAX_AUTHORITY_EVENTS) return fail("AUTHORITY_HISTORY_LIMIT");
    const keys = await this.store.listVersionedObjectKeys(this.eventPrefix, MAX_AUTHORITY_EVENTS);
    if (keys.length !== head.sequence) return fail("EVENT_HISTORY_INCOMPLETE_OR_FORKED");
    const eventKeys = new Map<number, string>();
    for (const key of keys) {
      if (!key.startsWith(this.eventPrefix)) return fail("EVENT_HISTORY_KEY");
      const parsedKey = /^(\d{12})-([0-9a-f]{64})\.json$/.exec(key.slice(this.eventPrefix.length));
      if (!parsedKey) return fail("EVENT_HISTORY_KEY");
      const sequence = Number(parsedKey[1]);
      if (sequence < 1 || sequence > head.sequence || eventKeys.has(sequence)) return fail("EVENT_HISTORY_SEQUENCE_FORK");
      eventKeys.set(sequence, key);
    }
    let previousHash: string | null = null;
    let activeEpoch = this.scope.initialEpoch;
    let latestProofHash: string | null = null;
    let protocolState: RecoveryProtocolState = "ACTIVE";
    let pending: PendingRecoveryOperation | null = null;
    let revoked = false;
    let activatedEvidenceDigest: string | null = null;
    let finalHash = "";
    for (let sequence = 1; sequence <= head.sequence; sequence += 1) {
      const key = eventKeys.get(sequence);
      if (!key) return fail("EVENT_HISTORY_SEQUENCE_FORK");
      const match = /^(\d{12})-([0-9a-f]{64})\.json$/.exec(key.slice(this.eventPrefix.length));
      if (!match || match[1] !== String(sequence).padStart(12, "0")) return fail("EVENT_HISTORY_KEY");
      const versions = await this.store.readVersionedObjectHistory(key, MAX_OBJECT_BYTES, 2);
      if (versions.length !== 1 || !versions[0]!.isLatest || versions[0]!.retentionMode !== "COMPLIANCE" ||
          versions[0]!.retainUntil.getTime() <= Date.now() || sha(versions[0]!.body) !== match[2]) return fail("EVENT_HISTORY_NOT_IMMUTABLE");
      const eventHash = sha(versions[0]!.body);
      let raw: unknown;
      try { raw = JSON.parse(versions[0]!.body.toString("utf8")); } catch { return fail("MALFORMED_EVENT_HISTORY"); }
      if (!isObject(raw) || raw.version !== 1 || raw.sequence !== sequence || typeof raw.type !== "string") return fail("EVENT_HISTORY_SEQUENCE");
      if (sequence === 1) {
        if (previousHash !== null || !exactKeys(raw, ["version", "sequence", "type", "ledgerId", "initialEpoch"]) ||
            raw.type !== "GENESIS" || raw.ledgerId !== this.scope.ledgerId || raw.initialEpoch !== this.scope.initialEpoch) return fail("GENESIS_MISMATCH");
      } else {
        if (revoked || raw.previous !== previousHash) return fail("EVENT_HISTORY_CHAIN");
        if (raw.type === "PROOF" || raw.type === "RECOVERY_RESERVED") {
          if (!exactKeys(raw, ["version", "sequence", "type", "previous", "proof"]) || !isObject(raw.proof) ||
              !exactKeys(raw.proof, ["version", "issuerId", "keyId", "challenge", "issuedAt", "expiresAt", "authoritySequence", "authorityHead", "identity", "backup", "restore", "ledger", "operation", "signature"])) return fail("PROOF_EVENT_MISMATCH");
          const { signature, ...eventClaims } = raw.proof;
          if (!validClaims(eventClaims) || typeof signature !== "string" || !verify(null, proofMessage(eventClaims), this.publicKey, Buffer.from(signature, "base64url")) ||
              eventClaims.authoritySequence !== sequence || eventClaims.authorityHead !== previousHash || eventClaims.issuerId !== this.scope.issuerId ||
              eventClaims.keyId !== this.keyId || !sameIdentity(eventClaims.identity, this.scope.identity) || eventClaims.ledger.ledgerId !== this.scope.ledgerId ||
              eventClaims.operation.previousEpoch !== activeEpoch || eventClaims.operation.freshEpoch === activeEpoch) return fail("PROOF_EVENT_MISMATCH");
          if (raw.type === "PROOF") {
            // Legacy v1 proof records activated immediately. Continue accepting and
            // replaying them exactly as written; new controller proofs are reservations.
            if (protocolState !== "ACTIVE") return fail("LEGACY_PROOF_DURING_RECOVERY");
            latestProofHash = proofHash({ ...eventClaims, signature } as SignedRecoveryProof);
            activeEpoch = eventClaims.operation.freshEpoch;
            protocolState = "ACTIVE";
            pending = null;
          } else {
            if (protocolState !== "ACTIVE") return fail("RECOVERY_ALREADY_PENDING");
            latestProofHash = proofHash({ ...eventClaims, signature } as SignedRecoveryProof);
            pending = { state: "RECOVERY_PENDING", operationId: eventClaims.operation.operationId, challenge: eventClaims.challenge,
              previousEpoch: eventClaims.operation.previousEpoch, freshEpoch: eventClaims.operation.freshEpoch, proofHash: latestProofHash,
              planDigest: eventClaims.operation.planDigest, repairOperationId: null, repairPlanDigest: null,
              repairAdmissionDigest: null, repairRowsDigest: null, repairReceiptDigest: null, repairProgressDigest: null,
              approvalId: null, transactionId: null };
            protocolState = "RECOVERY_PENDING";
          }
        } else if (raw.type === "REPAIR_PREPARED") {
          if (!exactKeys(raw, ["version", "sequence", "type", "previous", "operationId", "proofHash", "planDigest", "repairOperationId", "repairPlanDigest", "repairAdmissionDigest", "repairRowsDigest", "repairReceiptDigest", "repairProgressDigest", "approvalId"]) ||
              protocolState !== "RECOVERY_PENDING" || !pending || raw.operationId !== pending.operationId || raw.proofHash !== pending.proofHash ||
              raw.planDigest !== pending.planDigest || !UUID.test(String(raw.repairOperationId)) || !SHA256.test(String(raw.repairPlanDigest)) ||
              !SHA256.test(String(raw.repairAdmissionDigest)) || !SHA256.test(String(raw.repairRowsDigest)) || !SHA256.test(String(raw.repairReceiptDigest)) ||
              !SHA256.test(String(raw.repairProgressDigest)) || !UUID.test(String(raw.approvalId))) return fail("REPAIR_PREPARED_INVALID");
          const prior: PendingRecoveryOperation = pending ?? fail("REPAIR_PREPARED_INVALID");
          pending = { ...prior, state: "REPAIR_PREPARED", repairOperationId: String(raw.repairOperationId), repairPlanDigest: String(raw.repairPlanDigest),
            repairAdmissionDigest: String(raw.repairAdmissionDigest), repairRowsDigest: String(raw.repairRowsDigest),
            repairReceiptDigest: String(raw.repairReceiptDigest), repairProgressDigest: String(raw.repairProgressDigest), approvalId: String(raw.approvalId) };
          protocolState = "REPAIR_PREPARED";
        } else if (raw.type === "COMMIT_RECONCILIATION") {
          if (!exactKeys(raw, ["version", "sequence", "type", "previous", "operationId", "repairOperationId", "proofHash", "transactionId"]) ||
              protocolState !== "REPAIR_PREPARED" || !pending || raw.operationId !== pending.operationId || raw.repairOperationId !== pending.repairOperationId || raw.proofHash !== pending.proofHash ||
              typeof raw.transactionId !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(raw.transactionId) || BigInt(raw.transactionId) > 0xffff_ffff_ffff_ffffn) return fail("COMMIT_RECONCILIATION_INVALID");
          const prior: PendingRecoveryOperation = pending ?? fail("COMMIT_RECONCILIATION_INVALID");
          pending = { ...prior, state: "COMMIT_RECONCILIATION", transactionId: raw.transactionId };
          protocolState = "COMMIT_RECONCILIATION";
        } else if (raw.type === "EPOCH_ACTIVATED") {
          if (!exactKeys(raw, ["version", "sequence", "type", "previous", "operationId", "repairOperationId", "proofHash", "transactionId", "reconciliationDigest"]) ||
              protocolState !== "COMMIT_RECONCILIATION" || !pending || raw.operationId !== pending.operationId || raw.repairOperationId !== pending.repairOperationId || raw.proofHash !== pending.proofHash ||
              raw.transactionId !== pending.transactionId || !SHA256.test(String(raw.reconciliationDigest))) return fail("EPOCH_ACTIVATION_INVALID");
          if (!pending) return fail("EPOCH_ACTIVATION_INVALID");
          activeEpoch = pending.freshEpoch;
          activatedEvidenceDigest = String(raw.reconciliationDigest);
          pending = null;
          protocolState = "ACTIVE";
        } else if (raw.type === "RECOVERY_FENCED") {
          if (!exactKeys(raw, ["version", "sequence", "type", "previous", "operationId", "proofHash", "reasonDigest"]) ||
              protocolState === "ACTIVE" || !pending || raw.operationId !== pending.operationId || raw.proofHash !== pending.proofHash ||
              !SHA256.test(String(raw.reasonDigest))) return fail("RECOVERY_FENCE_INVALID");
          const prior: PendingRecoveryOperation = pending ?? fail("RECOVERY_FENCE_INVALID");
          pending = { ...prior, state: "FENCED" };
          protocolState = "FENCED";
        } else if (raw.type === "REVOKED") {
          if (!exactKeys(raw, ["version", "sequence", "type", "previous"])) return fail("REVOCATION_EVENT");
          latestProofHash = null;
          pending = null;
          protocolState = "FENCED";
          revoked = true;
        } else return fail("UNKNOWN_AUTHORITY_EVENT");
      }
      previousHash = eventHash;
      finalHash = eventHash;
    }
    const storedState = head.protocolState ?? "ACTIVE";
    const storedPending = head.pendingRecovery ?? null;
    if (head.sequence !== keys.length || head.eventHash !== finalHash || head.activeEpoch !== activeEpoch ||
        head.latestProofHash !== latestProofHash || head.revoked !== revoked || storedState !== protocolState || stable(storedPending) !== stable(pending) ||
        (head.activatedEvidenceDigest ?? null) !== activatedEvidenceDigest) return fail("AUTHORITY_HEAD_EVENT_HISTORY_MISMATCH");
  }

  private async readHead(): Promise<{ record: SignedHead; etag: string } | null> {
    const history = await this.store.readVersionedObjectHistory(this.headKey, MAX_OBJECT_BYTES, 100_000);
    if (history.length === 0) return null;
    const latest = history.filter(item => item.isLatest);
    if (latest.length !== 1) return fail("AMBIGUOUS_HEAD_HISTORY");
    const parsedHeads: SignedHead[] = [];
    for (const version of history) {
      if (version.retentionMode !== "COMPLIANCE" || !(version.retainUntil instanceof Date) || version.retainUntil.getTime() <= Date.now()) return fail("HEAD_VERSION_NOT_IMMUTABLE");
      let item: unknown;
      try { item = JSON.parse(version.body.toString("utf8")); } catch { return fail("MALFORMED_HEAD_HISTORY"); }
      if (!validateHead(item, this.publicKey, { ...this.scope, keyId: this.keyId })) return fail("UNAUTHENTICATED_HEAD_HISTORY");
      parsedHeads.push(item);
    }
    const maxSequence = parsedHeads.reduce((maximum, item) => Math.max(maximum, item.value.sequence), 0);
    const maxHeads = parsedHeads.filter(item => item.value.sequence === maxSequence);
    const currentIndex = history.findIndex(item => item.isLatest);
    const parsed = parsedHeads[currentIndex];
    if (!parsed || parsed.value.sequence !== maxSequence || maxHeads.some(item => item.value.eventHash !== parsed.value.eventHash)) return fail("HEAD_ROLLBACK_OR_FORK");
    const object = latest[0]!;
    const event = await this.store.readConditionalObject(this.eventKey(parsed.value.sequence, parsed.value.eventHash), MAX_OBJECT_BYTES);
    if (!event || sha(event.body) !== parsed.value.eventHash) return fail("AUTHORITY_EVENT_MISSING_OR_CHANGED");
    let eventRecord: unknown;
    try { eventRecord = JSON.parse(event.body.toString("utf8")); } catch { return fail("MALFORMED_EVENT"); }
    if (!isObject(eventRecord) || eventRecord.version !== 1 || eventRecord.sequence !== parsed.value.sequence) return fail("EVENT_SEQUENCE");
    if (parsed.value.sequence === 1 && (!exactKeys(eventRecord, ["version","sequence","type","ledgerId","initialEpoch"]) ||
        eventRecord.type !== "GENESIS" || eventRecord.ledgerId !== parsed.value.ledgerId || eventRecord.initialEpoch !== parsed.value.activeEpoch || parsed.value.latestProofHash !== null)) return fail("GENESIS_MISMATCH");
    await this.verifyEventHistory(parsed.value);
    return { record: parsed, etag: object.etag };
  }
  async initialize(): Promise<void> {
    const current = await this.readHead();
    if (current) return fail("ALREADY_INITIALIZED");
    const event = Buffer.from(stable({ version: 1, sequence: 1, type: "GENESIS", ledgerId: this.scope.ledgerId, initialEpoch: this.scope.initialEpoch }));
    const eventHash = sha(event);
    const value: AuthorityHead = { version: 1, issuerId: this.scope.issuerId, keyId: this.keyId,
      ledgerId: this.scope.ledgerId, identity: this.scope.identity, sequence: 1, eventHash,
      activeEpoch: this.scope.initialEpoch, latestProofHash: null, revoked: false, protocolState: "ACTIVE", pendingRecovery: null, activatedEvidenceDigest: null };
    const initialized = signHead(value, this.privateKey);
    const eventWrite = await this.store.putConditionalObject({ key: this.eventKey(1, eventHash), body: event, contentType: "application/json" }, null);
    if (!eventWrite.etag) return fail("EVENT_WRITE_UNCONFIRMED");
    const result = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(initialized)), contentType: "application/json" }, null);
    if (!result.etag) return fail("HEAD_WRITE_UNCONFIRMED");
  }
  private async appendProtocolEvent(
    current: { readonly record: SignedHead; readonly etag: string },
    payload: Record<string, unknown>,
    patch: Partial<AuthorityHead>,
  ): Promise<AuthorityHead> {
    const old = current.record.value;
    const sequence = old.sequence + 1;
    const event = { version: 1, sequence, previous: old.eventHash, ...payload };
    const body = Buffer.from(stable(event));
    const eventHash = sha(body);
    const nextValue: AuthorityHead = { ...old, ...patch, sequence, eventHash };
    const signed = signHead(nextValue, this.privateKey);
    let headWrite: { etag?: string };
    try { headWrite = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(signed)), contentType: "application/json" }, current.etag); }
    catch { return fail("HEAD_WRITE_UNCONFIRMED"); }
    if (!headWrite.etag) return fail("HEAD_WRITE_UNCONFIRMED");
    let eventWrite: { etag?: string };
    try { eventWrite = await this.store.putConditionalObject({ key: this.eventKey(sequence, eventHash), body, contentType: "application/json" }, null); }
    catch { return fail("EVENT_WRITE_UNCONFIRMED_FENCED"); }
    if (!eventWrite.etag) return fail("EVENT_WRITE_UNCONFIRMED_FENCED");
    return nextValue;
  }
  async recoveryState(): Promise<RecoveryAuthorityState> {
    const current = await this.readHead();
    if (!current) return fail("AUTHORITY_MISSING");
    return Object.freeze({ state: current.record.value.protocolState ?? "ACTIVE", activeEpoch: current.record.value.activeEpoch,
      pending: current.record.value.pendingRecovery ?? null, revoked: current.record.value.revoked });
  }
  /** Recover the exact signed reservation after a lost response; never re-issues or changes its epoch. */
  async reservedProofForChallenge(challenge: string): Promise<SignedRecoveryProof> {
    if (!UUID.test(challenge)) return fail("CHALLENGE_OR_TTL");
    const current = await this.readHead();
    if (!current || current.record.value.revoked || (current.record.value.protocolState ?? "ACTIVE") === "ACTIVE") return fail("RECOVERY_NOT_PENDING");
    const pending = current.record.value.pendingRecovery;
    if (!pending || pending.challenge !== challenge) return fail("RECOVERY_CHALLENGE_MISMATCH");
    const keys = await this.store.listVersionedObjectKeys(this.eventPrefix, MAX_AUTHORITY_EVENTS);
    for (const key of keys) {
      const versions = await this.store.readVersionedObjectHistory(key, MAX_OBJECT_BYTES, 2);
      const body = versions.find(item => item.isLatest)?.body;
      if (!body) continue;
      let raw: unknown;
      try { raw = JSON.parse(body.toString("utf8")); } catch { return fail("MALFORMED_EVENT_HISTORY"); }
      if (!isObject(raw) || raw.type !== "RECOVERY_RESERVED" || !isObject(raw.proof) || raw.proof.challenge !== challenge) continue;
      const proof = raw.proof as unknown as SignedRecoveryProof;
      const { signature, ...claims } = proof;
      if (!validClaims(claims) || typeof signature !== "string" || !verify(null, proofMessage(claims), this.publicKey, Buffer.from(signature, "base64url")) ||
          proofHash(proof) !== pending.proofHash || proof.operation.freshEpoch !== pending.freshEpoch) return fail("RECOVERY_RESERVATION_MISMATCH");
      return Object.freeze(proof);
    }
    return fail("RECOVERY_RESERVATION_MISSING");
  }
  async prepareRepair(input: { readonly proof: SignedRecoveryProof; readonly repairOperationId: string; readonly repairPlanDigest: string;
    readonly repairAdmissionDigest: string; readonly repairRowsDigest: string; readonly repairReceiptDigest: string;
    readonly repairProgressDigest: string; readonly approvalId: string }): Promise<RecoveryAuthorityState> {
    const { proof, repairOperationId, repairPlanDigest, repairAdmissionDigest, repairRowsDigest, repairReceiptDigest, repairProgressDigest, approvalId } = input;
    if (!UUID.test(repairOperationId) || !UUID.test(approvalId) || ![repairPlanDigest, repairAdmissionDigest, repairRowsDigest, repairReceiptDigest, repairProgressDigest].every(value => SHA256.test(value))) return fail("REPAIR_PREPARATION_SCHEMA");
    const current = await this.readHead();
    if (!current || current.record.value.revoked) return fail("AUTHORITY_UNAVAILABLE_OR_REVOKED");
    const pending = current.record.value.pendingRecovery ?? null;
    const hashValue = proofHash(proof);
    if (current.record.value.protocolState === "REPAIR_PREPARED" && pending?.proofHash === hashValue && pending.repairOperationId === repairOperationId &&
        pending.repairPlanDigest === repairPlanDigest && pending.repairAdmissionDigest === repairAdmissionDigest && pending.repairRowsDigest === repairRowsDigest &&
        pending.repairReceiptDigest === repairReceiptDigest && pending.repairProgressDigest === repairProgressDigest && pending.approvalId === approvalId) return this.recoveryState();
    if (current.record.value.protocolState !== "RECOVERY_PENDING" || !pending || pending.proofHash !== hashValue || pending.operationId !== proof.operation.operationId ||
        proof.operation.planDigest !== pending.planDigest || proof.operation.freshEpoch !== pending.freshEpoch) return fail("RECOVERY_NOT_PENDING");
    const nextPending: PendingRecoveryOperation = { ...pending, state: "REPAIR_PREPARED", repairOperationId, repairPlanDigest, repairAdmissionDigest,
      repairRowsDigest, repairReceiptDigest, repairProgressDigest, approvalId };
    await this.appendProtocolEvent(current, { type: "REPAIR_PREPARED", operationId: pending.operationId, proofHash: hashValue, planDigest: pending.planDigest,
      repairOperationId, repairPlanDigest, repairAdmissionDigest, repairRowsDigest, repairReceiptDigest, repairProgressDigest, approvalId },
      { protocolState: "REPAIR_PREPARED", pendingRecovery: nextPending });
    return this.recoveryState();
  }
  async prepareRepairWithOidcApproval(input: {
    readonly proof: SignedRecoveryProof;
    readonly repairOperationId: string;
    readonly repairPlanDigest: string;
    readonly repairAdmissionDigest: string;
    readonly repairRowsDigest: string;
    readonly repairReceiptDigest: string;
    readonly repairProgressDigest: string;
    readonly approvalId: string;
    readonly iamAuthority: NonRewindableIamAuthority;
    readonly actor: OidcOperationActor;
    readonly tenantId?: string | null;
    readonly authorityEpoch: number;
    readonly verificationKeys?: readonly OidcApprovalVerificationKey[];
    readonly liveVerifier?: LiveOidcActorVerifier;
  }): Promise<{ readonly recoveryState: RecoveryAuthorityState; readonly approval: NonRewindableOidcApprovalRecord }> {
    const approval = await verifyAndConsumeOidcOperationApproval({
      authority: input.iamAuthority,
      approvalId: input.approvalId,
      expectedActor: input.actor,
      expectedBinding: {
        applicationId: this.scope.identity.applicationId,
        installationId: this.scope.identity.installationId,
        tenantId: input.tenantId ?? null,
        operationId: input.repairOperationId,
        operationKind: "RECOVERY_REPAIR",
        planDigest: input.repairPlanDigest,
        targetDigest: input.repairAdmissionDigest,
        authorityEpoch: input.authorityEpoch,
        ledgerHead: input.proof.ledger.head,
      },
      ...(input.verificationKeys !== undefined ? { verificationKeys: input.verificationKeys } : {}),
      ...(input.liveVerifier !== undefined ? { liveVerifier: input.liveVerifier } : {}),
    });
    const recoveryState = await this.prepareRepair({
      proof: input.proof,
      repairOperationId: input.repairOperationId,
      repairPlanDigest: input.repairPlanDigest,
      repairAdmissionDigest: input.repairAdmissionDigest,
      repairRowsDigest: input.repairRowsDigest,
      repairReceiptDigest: input.repairReceiptDigest,
      repairProgressDigest: input.repairProgressDigest,
      approvalId: approval.approvalId,
    });
    return { recoveryState, approval };
  }
  async beginCommitReconciliation(input: { readonly proof: SignedRecoveryProof; readonly transactionId: string }): Promise<RecoveryAuthorityState> {
    const { proof, transactionId } = input;
    if (!/^(0|[1-9][0-9]{0,19})$/.test(transactionId) || BigInt(transactionId) > 0xffff_ffff_ffff_ffffn) return fail("XID8_INVALID");
    const current = await this.readHead();
    if (!current || current.record.value.revoked) return fail("AUTHORITY_UNAVAILABLE_OR_REVOKED");
    const pending = current.record.value.pendingRecovery ?? null;
    const hashValue = proofHash(proof);
    if (current.record.value.protocolState === "COMMIT_RECONCILIATION" && pending?.proofHash === hashValue && pending.transactionId === transactionId) return this.recoveryState();
    if (current.record.value.protocolState !== "REPAIR_PREPARED" || !pending || pending.proofHash !== hashValue || !pending.repairOperationId) return fail("REPAIR_NOT_PREPARED");
    const nextPending: PendingRecoveryOperation = { ...pending, state: "COMMIT_RECONCILIATION", transactionId };
    await this.appendProtocolEvent(current, { type: "COMMIT_RECONCILIATION", operationId: pending.operationId, repairOperationId: pending.repairOperationId,
      proofHash: hashValue, transactionId }, { protocolState: "COMMIT_RECONCILIATION", pendingRecovery: nextPending });
    return this.recoveryState();
  }
  async activateAfterReconciliation(proof: SignedRecoveryProof, evidence: VerifiedRecoveryCommitEvidence): Promise<RecoveryAuthorityState> {
    if (!isObject(evidence) || !exactKeys(evidence as unknown as Record<string, unknown>, ["version", "identity", "sourceOperationId", "repairOperationId", "transactionId", "planDigest", "rowsDigest", "receiptDigest", "progressDigest", "approvalId", "repairAdmissionDigest", "ledger", "databaseJournalDigest"]) ||
        evidence.version !== 1 || !validIdentity(evidence.identity) || !isObject(evidence.ledger) ||
        !exactKeys(evidence.ledger as unknown as Record<string, unknown>, ["ledgerId", "sequence", "head", "operationId", "outcome"]) || evidence.ledger.outcome !== "COMMITTED" ||
        !Number.isSafeInteger(evidence.ledger.sequence) || evidence.ledger.sequence < 2 || !SHA256.test(evidence.ledger.head) ||
        ![evidence.rowsDigest, evidence.receiptDigest, evidence.progressDigest, evidence.repairAdmissionDigest, evidence.databaseJournalDigest, evidence.planDigest].every(value => SHA256.test(value)) ||
        !UUID.test(evidence.approvalId) || !/^(0|[1-9][0-9]{0,19})$/.test(evidence.transactionId) || BigInt(evidence.transactionId) > 0xffff_ffff_ffff_ffffn) return fail("RECONCILIATION_EVIDENCE_SCHEMA");
    const current = await this.readHead();
    if (!current || current.record.value.revoked) return fail("AUTHORITY_UNAVAILABLE_OR_REVOKED");
    const pending = current.record.value.pendingRecovery ?? null;
    const hashValue = proofHash(proof);
    const reconciliationDigest = sha(stable(["VIBRESS-RECOVERY-COMMIT-RECONCILIATION-V1", evidence]));
    if (current.record.value.protocolState === "ACTIVE" && current.record.value.activeEpoch === proof.operation.freshEpoch &&
        current.record.value.latestProofHash === hashValue && current.record.value.activatedEvidenceDigest === reconciliationDigest) return this.recoveryState();
    if (current.record.value.protocolState !== "COMMIT_RECONCILIATION" || !pending || pending.proofHash !== hashValue ||
        evidence.identity.systemIdentifier !== this.scope.identity.systemIdentifier || !sameIdentity(evidence.identity, this.scope.identity) ||
        evidence.sourceOperationId !== pending.operationId || evidence.repairOperationId !== pending.repairOperationId ||
        evidence.transactionId !== pending.transactionId || evidence.planDigest !== pending.repairPlanDigest || evidence.approvalId !== pending.approvalId ||
        evidence.repairAdmissionDigest !== pending.repairAdmissionDigest || evidence.rowsDigest !== pending.repairRowsDigest ||
        evidence.receiptDigest !== pending.repairReceiptDigest || evidence.progressDigest !== pending.repairProgressDigest ||
        evidence.ledger.ledgerId !== this.scope.ledgerId || evidence.ledger.operationId !== pending.repairOperationId) return fail("RECONCILIATION_EVIDENCE_MISMATCH");
    await this.appendProtocolEvent(current, { type: "EPOCH_ACTIVATED", operationId: pending.operationId, repairOperationId: pending.repairOperationId,
      proofHash: hashValue, transactionId: pending.transactionId, reconciliationDigest },
      { activeEpoch: pending.freshEpoch, protocolState: "ACTIVE", pendingRecovery: null, activatedEvidenceDigest: reconciliationDigest });
    return this.recoveryState();
  }
  async fenceRecovery(proof: SignedRecoveryProof, reasonDigest: string): Promise<RecoveryAuthorityState> {
    if (!SHA256.test(reasonDigest)) return fail("RECOVERY_FENCE_SCHEMA");
    const current = await this.readHead();
    if (!current) return fail("AUTHORITY_MISSING");
    const pending = current.record.value.pendingRecovery ?? null;
    const hashValue = proofHash(proof);
    if (current.record.value.protocolState === "FENCED" && pending?.proofHash === hashValue) return this.recoveryState();
    if (!pending || pending.proofHash !== hashValue || current.record.value.protocolState === "ACTIVE") return fail("RECOVERY_NOT_FENCED");
    const nextPending: PendingRecoveryOperation = { ...pending, state: "FENCED" };
    await this.appendProtocolEvent(current, { type: "RECOVERY_FENCED", operationId: pending.operationId, proofHash: hashValue, reasonDigest },
      { protocolState: "FENCED", pendingRecovery: nextPending });
    return this.recoveryState();
  }
  async issueProof(challenge: string, claimsInput: RecoveryProofInput, ttlMs = 60_000): Promise<SignedRecoveryProof> {
    if (process.env.NODE_ENV !== "test") return fail("UNTRUSTED_CALLER_CLAIMS");
    return this.issueClaims(challenge, claimsInput, ttlMs);
  }
  verifyControllerObservation(challenge: string, observationInput: unknown): RestoreControllerObservation {
    if (!this.restoreControllerPublicKey || !isObject(observationInput) ||
        !exactKeys(observationInput, ["version", "controllerId", "challenge", "issuedAt", "expiresAt", "claims", "backupVerification", "restoreVerification", "ledgerVerification", "signature"])) return fail("CONTROLLER_OBSERVATION_MISSING");
    const { signature, ...observation } = observationInput;
    if (observation.version !== 1 || typeof observation.controllerId !== "string" || !IDENT.test(observation.controllerId) ||
        observation.challenge !== challenge || !UUID.test(challenge) || !Number.isSafeInteger(observation.issuedAt) || !Number.isSafeInteger(observation.expiresAt) ||
        typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature) ||
        !verify(null, controllerMessage(observation as unknown as Omit<RestoreControllerObservation, "signature">), this.restoreControllerPublicKey, Buffer.from(signature, "base64url"))) return fail("CONTROLLER_OBSERVATION_SIGNATURE");
    const now = Date.now();
    if ((observation.issuedAt as number) > now + 5_000 || (observation.expiresAt as number) <= now ||
        (observation.expiresAt as number) - (observation.issuedAt as number) > 60_000) return fail("CONTROLLER_OBSERVATION_FRESHNESS");
    if (!isObject(observation.claims) || !isObject(observation.backupVerification) || !isObject(observation.restoreVerification) || !isObject(observation.ledgerVerification)) return fail("CONTROLLER_OBSERVATION_SCHEMA");
    const c = observation.claims as unknown as RecoveryProofInput;
    const b = observation.backupVerification;
    const r = observation.restoreVerification;
    const l = observation.ledgerVerification;
    if (!exactKeys(b, ["verifier", "succeeded", "manifestSha256"]) || b.verifier !== "pg_verifybackup" || b.succeeded !== true ||
        b.manifestSha256 !== c.backup?.sha256 || !exactKeys(r, ["databaseName", "databaseOid", "systemIdentifier", "timeline", "isInRecovery", "replayedToLsn", "targetName", "targetLsn"]) ||
        r.databaseName !== c.identity?.databaseName || r.databaseOid !== c.identity?.databaseOid || r.systemIdentifier !== c.identity?.systemIdentifier ||
        r.timeline !== c.restore?.restoredTimeline || r.isInRecovery !== false || r.replayedToLsn !== c.restore?.replayedToLsn ||
        r.targetName !== c.restore?.targetName || r.targetLsn !== c.restore?.targetLsn ||
        !exactKeys(l, ["ledgerId", "sequence", "head", "operationId", "planDigest", "expectedRowsDigest", "receiptDigest", "progressDigest"]) ||
        l.ledgerId !== c.ledger?.ledgerId || l.sequence !== c.ledger?.sequence || l.head !== c.ledger?.head ||
        l.operationId !== c.operation?.operationId || l.planDigest !== c.operation?.planDigest || l.expectedRowsDigest !== c.operation?.expectedRowsDigest ||
        l.receiptDigest !== c.operation?.receiptDigest || l.progressDigest !== c.operation?.progressDigest ||
        !validClaims({ version: 1, issuerId: this.scope.issuerId, keyId: this.keyId, challenge, issuedAt: now, expiresAt: now + 1_000,
          authoritySequence: 2, authorityHead: "0".repeat(64), ...c })) return fail("CONTROLLER_OBSERVATION_BINDING");
    if (!sameIdentity(c.identity, this.scope.identity) || c.ledger.ledgerId !== this.scope.ledgerId) return fail("CONTROLLER_OBSERVATION_SCOPE");
    return Object.freeze({ ...observation, signature }) as unknown as RestoreControllerObservation;
  }
  async issueProofFromControllerObservation(challenge: string, observationInput: unknown): Promise<SignedRecoveryProof> {
    const observation = this.verifyControllerObservation(challenge, observationInput);
    const now = Date.now();
    return this.issueClaims(challenge, observation.claims, Math.min(60_000, observation.expiresAt - now));
  }
  private async issueClaims(challenge: string, claimsInput: RecoveryProofInput, ttlMs: number): Promise<SignedRecoveryProof> {
    if (!UUID.test(challenge) || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > MAX_PROOF_AGE_MS) return fail("CHALLENGE_OR_TTL");
    const current = await this.readHead();
    if (!current || current.record.value.revoked) return fail("AUTHORITY_UNAVAILABLE_OR_REVOKED");
    if ((current.record.value.protocolState ?? "ACTIVE") !== "ACTIVE" || (current.record.value.pendingRecovery ?? null) !== null) return fail("RECOVERY_ALREADY_PENDING");
    if (!sameIdentity(claimsInput.identity, this.scope.identity) || claimsInput.ledger.ledgerId !== this.scope.ledgerId ||
        claimsInput.operation.previousEpoch !== current.record.value.activeEpoch || claimsInput.operation.freshEpoch === current.record.value.activeEpoch) return fail("SCOPE_OR_EPOCH");
    const now = Date.now();
    const claims: RecoveryProofClaims = {
      version: 1, issuerId: this.scope.issuerId, keyId: this.keyId, challenge, issuedAt: now, expiresAt: now + ttlMs,
      authoritySequence: current.record.value.sequence + 1, authorityHead: current.record.value.eventHash,
      identity: { ...claimsInput.identity }, backup: { ...claimsInput.backup },
      restore: { ...claimsInput.restore, ancestry: claimsInput.restore.ancestry.map(x => ({ ...x })) },
      ledger: { ...claimsInput.ledger }, operation: { ...claimsInput.operation },
    };
    if (!validClaims(claims)) return fail("CLAIMS_INVALID");
    const proof: SignedRecoveryProof = { ...claims, signature: sign(null, proofMessage(claims), this.privateKey).toString("base64url") };
    const hashValue = proofHash(proof);
    const eventBody = Buffer.from(stable({ version: 1, sequence: claims.authoritySequence, type: "RECOVERY_RESERVED", previous: current.record.value.eventHash, proof }));
    const eventHash = sha(eventBody);
    const pending: PendingRecoveryOperation = { state: "RECOVERY_PENDING", operationId: claims.operation.operationId,
      challenge: claims.challenge, previousEpoch: claims.operation.previousEpoch, freshEpoch: claims.operation.freshEpoch,
      proofHash: hashValue, planDigest: claims.operation.planDigest, repairOperationId: null, repairPlanDigest: null,
      repairAdmissionDigest: null, repairRowsDigest: null, repairReceiptDigest: null, repairProgressDigest: null,
      approvalId: null, transactionId: null };
    const nextValue: AuthorityHead = { ...current.record.value, sequence: claims.authoritySequence,
      eventHash, activeEpoch: claims.operation.previousEpoch, latestProofHash: hashValue, protocolState: "RECOVERY_PENDING", pendingRecovery: pending };
    const next = signHead(nextValue, this.privateKey);
    // CAS the head first so losing concurrent writers cannot leave competing event records.
    // A crash before the immutable event write makes the authority unavailable, never permissive.
    const headResult = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(next)), contentType: "application/json" }, current.etag);
    if (!headResult.etag) return fail("HEAD_WRITE_UNCONFIRMED");
    const eventResult = await this.store.putConditionalObject({ key: this.eventKey(nextValue.sequence, eventHash), body: eventBody, contentType: "application/json" }, null);
    if (!eventResult.etag) return fail("EVENT_WRITE_UNCONFIRMED");
    return proof;
  }
  async verifyProof(proofInput: unknown, expected: RecoveryProofExpectation): Promise<SignedRecoveryProof> {
    if (!isObject(proofInput) || !exactKeys(proofInput, ["version","issuerId","keyId","challenge","issuedAt","expiresAt","authoritySequence","authorityHead","identity","backup","restore","ledger","operation","signature"]) || typeof proofInput.signature !== "string") return fail("PROOF_MALFORMED");
    const { signature, ...claims } = proofInput;
    if (!validClaims(claims) || !/^[A-Za-z0-9_-]{86}$/.test(signature) ||
        !verify(null, proofMessage(claims), this.publicKey, Buffer.from(signature, "base64url"))) return fail("PROOF_SIGNATURE");
    const proof = { ...claims, signature } as SignedRecoveryProof;
    const now = expected.now ?? Date.now();
    if (!Number.isSafeInteger(now) || proof.issuedAt > now + 5_000 || proof.expiresAt <= now ||
        proof.expiresAt - proof.issuedAt > MAX_PROOF_AGE_MS || proof.challenge !== expected.challenge ||
        !sameIdentity(proof.identity, expected.identity) || proof.backup.backupId !== expected.backupId ||
        proof.restore.targetName !== expected.restoreTargetName || proof.restore.restoredTimeline !== expected.restoredTimeline ||
        proof.ledger.ledgerId !== expected.ledgerId || proof.ledger.sequence !== expected.ledgerSequence || proof.ledger.head !== expected.ledgerHead ||
        proof.operation.operationId !== expected.operationId || proof.operation.manifestDigest !== expected.manifestDigest ||
        proof.operation.planDigest !== expected.planDigest || proof.operation.tenantId !== expected.tenantId ||
        proof.operation.resourceId !== expected.resourceId || proof.operation.column !== expected.column ||
        proof.operation.expectedRowsDigest !== expected.expectedRowsDigest || proof.operation.receiptDigest !== expected.receiptDigest ||
        proof.operation.progressDigest !== expected.progressDigest || proof.operation.previousEpoch !== expected.previousEpoch) return fail("PROOF_BINDING_OR_FRESHNESS");
    const current = await this.readHead();
    if (!current || current.record.value.revoked || current.record.value.latestProofHash !== proofHash(proof)) return fail("STALE_REPLAYED_OR_REVOKED");
    const state = current.record.value.protocolState ?? "ACTIVE";
    const pending = current.record.value.pendingRecovery ?? null;
    const reserved = state !== "ACTIVE" && pending?.proofHash === proofHash(proof) && pending.freshEpoch === proof.operation.freshEpoch;
    const activated = state === "ACTIVE" && current.record.value.activeEpoch === proof.operation.freshEpoch;
    if (!reserved && !activated) return fail("STALE_REPLAYED_OR_REVOKED");
    return proof;
  }
  async revoke(): Promise<void> {
    const current = await this.readHead();
    if (!current) return fail("AUTHORITY_MISSING");
    if (current.record.value.revoked) return;
    const event = Buffer.from(stable({ version: 1, sequence: current.record.value.sequence + 1, type: "REVOKED", previous: current.record.value.eventHash }));
    const value: AuthorityHead = { ...current.record.value, sequence: current.record.value.sequence + 1,
      eventHash: sha(event), latestProofHash: null, revoked: true, protocolState: "FENCED", pendingRecovery: null };
    const record = signHead(value, this.privateKey);
    const result = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(record)), contentType: "application/json" }, current.etag);
    if (!result.etag) return fail("HEAD_WRITE_UNCONFIRMED");
    const written = await this.store.putConditionalObject({ key: this.eventKey(value.sequence, value.eventHash), body: event, contentType: "application/json" }, null);
    if (!written.etag) return fail("EVENT_WRITE_UNCONFIRMED");
  }
  createChallenge(): string { return randomUUID(); }
}
