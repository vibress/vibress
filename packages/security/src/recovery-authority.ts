import { createHash, randomUUID, sign, verify, type KeyObject } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const IDENT = /^[a-z][a-z0-9_-]{1,62}$/;
const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PG_LSN = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/;
const MAX_PROOF_AGE_MS = 5 * 60_000;
const MAX_OBJECT_BYTES = 128 * 1024;

/** Minimal capability contract implemented by the supported S3 storage adapter. */
export interface RecoveryAuthorityObjectStore {
  readConditionalObject(key: string, maxBytes: number): Promise<{ body: Buffer; etag: string } | null>;
  putConditionalObject(input: { key: string; body: Buffer; contentType?: string; contentLength?: number }, expectedEtag: string | null): Promise<{ etag?: string }>;
  readVersionedObjectHistory(key: string, maxBytes: number, maxVersions: number): Promise<Array<{ body: Buffer; etag: string; versionId: string; isLatest: boolean; retainUntil: Date; retentionMode: "GOVERNANCE" | "COMPLIANCE" }>>;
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
export interface RecoveryAuthorityScope {
  readonly identity: RecoveryDatabaseIdentity;
  readonly issuerId: string;
  readonly keyId: string;
  readonly ledgerId: string;
  readonly initialEpoch: string;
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
function proofHash(proof: SignedRecoveryProof): string { return sha(Buffer.concat([proofMessage(proof), Buffer.from(proof.signature)])); }
function signHead(value: AuthorityHead, key: KeyObject): SignedHead { return { value, signature: sign(null, headMessage(value), key).toString("base64url") }; }
function validateHead(value: unknown, publicKey: KeyObject, scope: RecoveryAuthorityScope): value is SignedHead {
  if (!isObject(value) || !exactKeys(value, ["value","signature"]) || !isObject(value.value) || typeof value.signature !== "string") return false;
  const h = value.value;
  return exactKeys(h, ["version","issuerId","keyId","ledgerId","identity","sequence","eventHash","activeEpoch","latestProofHash","revoked"]) &&
    h.version === 1 && h.issuerId === scope.issuerId && h.keyId === scope.keyId && h.ledgerId === scope.ledgerId &&
    validIdentity(h.identity) && sameIdentity(h.identity, scope.identity) && Number.isSafeInteger(h.sequence) && (h.sequence as number) >= 1 &&
    SHA256.test(String(h.eventHash)) && UUID.test(String(h.activeEpoch)) &&
    (h.latestProofHash === null || SHA256.test(String(h.latestProofHash))) && typeof h.revoked === "boolean" &&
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
  ) {
    if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519" ||
        publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" ||
        typeof store.readConditionalObject !== "function" || typeof store.putConditionalObject !== "function" ||
        typeof store.readVersionedObjectHistory !== "function" ||
        !validIdentity(scope.identity) || !IDENT.test(scope.issuerId) || !UUID.test(scope.ledgerId) ||
        !UUID.test(scope.initialEpoch) || !/^[A-Za-z0-9][A-Za-z0-9/_-]{0,180}$/.test(prefix)) fail("CONFIGURATION");
    this.publicKey = publicKey;
    this.keyId = sha(publicKey.export({ type: "spki", format: "der" }));
    if (scope.keyId !== this.keyId) fail("PINNED_KEY_ID");
    this.prefix = prefix.replace(/\/+$/, "");
  }
  private get headKey(): string { return `${this.prefix}/${this.scope.identity.installationId}/head.json`; }
  private eventKey(sequence: number, digest: string): string { return `${this.prefix}/${this.scope.identity.installationId}/events/${String(sequence).padStart(12,"0")}-${digest}.json`; }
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
    if (parsed.value.sequence === 1) {
      if (!exactKeys(eventRecord, ["version","sequence","type","ledgerId","initialEpoch"]) || eventRecord.type !== "GENESIS" || eventRecord.ledgerId !== parsed.value.ledgerId || eventRecord.initialEpoch !== parsed.value.activeEpoch || parsed.value.latestProofHash !== null) return fail("GENESIS_MISMATCH");
    } else if (parsed.value.revoked) {
      if (!exactKeys(eventRecord, ["version","sequence","type","previous"]) || eventRecord.type !== "REVOKED" || !SHA256.test(String(eventRecord.previous)) || parsed.value.latestProofHash !== null) return fail("REVOCATION_EVENT");
    } else {
      if (!exactKeys(eventRecord, ["version","sequence","type","previous","proof"]) || eventRecord.type !== "PROOF" || !SHA256.test(String(eventRecord.previous)) || !isObject(eventRecord.proof) || !exactKeys(eventRecord.proof, ["version","issuerId","keyId","challenge","issuedAt","expiresAt","authoritySequence","authorityHead","identity","backup","restore","ledger","operation","signature"])) return fail("PROOF_EVENT_MISMATCH");
      const { signature, ...eventClaims } = eventRecord.proof;
      if (!validClaims(eventClaims) || typeof signature !== "string" || !verify(null, proofMessage(eventClaims), this.publicKey, Buffer.from(signature, "base64url")) ||
          eventClaims.authoritySequence !== parsed.value.sequence || eventClaims.authorityHead !== eventRecord.previous ||
          eventClaims.issuerId !== this.scope.issuerId || eventClaims.keyId !== this.keyId || !sameIdentity(eventClaims.identity, this.scope.identity) ||
          eventClaims.ledger.ledgerId !== this.scope.ledgerId || proofHash({ ...eventClaims, signature } as SignedRecoveryProof) !== parsed.value.latestProofHash ||
          eventClaims.operation.freshEpoch !== parsed.value.activeEpoch) return fail("PROOF_EVENT_MISMATCH");
    }
    return { record: parsed, etag: object.etag };
  }
  async initialize(): Promise<void> {
    const current = await this.readHead();
    if (current) return fail("ALREADY_INITIALIZED");
    const event = Buffer.from(stable({ version: 1, sequence: 1, type: "GENESIS", ledgerId: this.scope.ledgerId, initialEpoch: this.scope.initialEpoch }));
    const eventHash = sha(event);
    const value: AuthorityHead = { version: 1, issuerId: this.scope.issuerId, keyId: this.keyId,
      ledgerId: this.scope.ledgerId, identity: this.scope.identity, sequence: 1, eventHash,
      activeEpoch: this.scope.initialEpoch, latestProofHash: null, revoked: false };
    const initialized = signHead(value, this.privateKey);
    const eventWrite = await this.store.putConditionalObject({ key: this.eventKey(1, eventHash), body: event, contentType: "application/json" }, null);
    if (!eventWrite.etag) return fail("EVENT_WRITE_UNCONFIRMED");
    const result = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(initialized)), contentType: "application/json" }, null);
    if (!result.etag) return fail("HEAD_WRITE_UNCONFIRMED");
  }
  async issueProof(challenge: string, claimsInput: Omit<RecoveryProofClaims, "version" | "issuerId" | "keyId" | "challenge" | "issuedAt" | "expiresAt" | "authoritySequence" | "authorityHead">, ttlMs = 60_000): Promise<SignedRecoveryProof> {
    if (!UUID.test(challenge) || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > MAX_PROOF_AGE_MS) return fail("CHALLENGE_OR_TTL");
    const current = await this.readHead();
    if (!current || current.record.value.revoked) return fail("AUTHORITY_UNAVAILABLE_OR_REVOKED");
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
    const eventBody = Buffer.from(stable({ version: 1, sequence: claims.authoritySequence, type: "PROOF", previous: current.record.value.eventHash, proof }));
    const eventHash = sha(eventBody);
    const nextValue: AuthorityHead = { ...current.record.value, sequence: claims.authoritySequence,
      eventHash, activeEpoch: claims.operation.freshEpoch, latestProofHash: hashValue };
    const next = signHead(nextValue, this.privateKey);
    const eventResult = await this.store.putConditionalObject({ key: this.eventKey(nextValue.sequence, eventHash), body: eventBody, contentType: "application/json" }, null);
    if (!eventResult.etag) return fail("EVENT_WRITE_UNCONFIRMED");
    const headResult = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(next)), contentType: "application/json" }, current.etag);
    if (!headResult.etag) return fail("HEAD_WRITE_UNCONFIRMED");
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
    if (!current || current.record.value.revoked || current.record.value.sequence !== proof.authoritySequence ||
        current.record.value.latestProofHash !== proofHash(proof) || current.record.value.activeEpoch !== proof.operation.freshEpoch) return fail("STALE_REPLAYED_OR_REVOKED");
    return proof;
  }
  async revoke(): Promise<void> {
    const current = await this.readHead();
    if (!current) return fail("AUTHORITY_MISSING");
    if (current.record.value.revoked) return;
    const event = Buffer.from(stable({ version: 1, sequence: current.record.value.sequence + 1, type: "REVOKED", previous: current.record.value.eventHash }));
    const value: AuthorityHead = { ...current.record.value, sequence: current.record.value.sequence + 1,
      eventHash: sha(event), latestProofHash: null, revoked: true };
    const record = signHead(value, this.privateKey);
    const written = await this.store.putConditionalObject({ key: this.eventKey(value.sequence, value.eventHash), body: event, contentType: "application/json" }, null);
    if (!written.etag) return fail("EVENT_WRITE_UNCONFIRMED");
    const result = await this.store.putConditionalObject({ key: this.headKey, body: Buffer.from(stable(record)), contentType: "application/json" }, current.etag);
    if (!result.etag) return fail("HEAD_WRITE_UNCONFIRMED");
  }
  createChallenge(): string { return randomUUID(); }
}
