import { createHash, randomUUID } from "node:crypto";
import type { RecoveryAuthorityObjectStore } from "./recovery-authority";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const PRINCIPAL_ID_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_CAS_RETRIES = 8;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type NonRewindableIamErrorCode =
  | "IAM_AUTHORITY_INVALID_INPUT"
  | "IAM_AUTHORITY_UNAVAILABLE"
  | "IAM_AUTHORITY_CORRUPT"
  | "IAM_AUTHORITY_CAS_CONFLICT"
  | "PRINCIPAL_REVOKED"
  | "OIDC_IDENTITY_NOT_FOUND"
  | "OIDC_IDENTITY_REVOKED"
  | "OIDC_IDENTITY_MISMATCH"
  | "INSTALLATION_TENANT_UNBOUND"
  | "INSTALLATION_TENANT_REVOKED"
  | "MEMBERSHIP_NOT_FOUND"
  | "MEMBERSHIP_REVOKED"
  | "MEMBERSHIP_PERMISSION_DRIFT"
  | "PG_IAM_REWIND_DETECTED"
  | "AUTHORITY_EPOCH_MISMATCH"
  | "APPROVAL_NOT_FOUND"
  | "APPROVAL_ALREADY_CONSUMED"
  | "APPROVAL_REVOKED"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_BINDING_MISMATCH";

export class NonRewindableIamError extends Error {
  readonly code: NonRewindableIamErrorCode;

  constructor(code: NonRewindableIamErrorCode, message: string) {
    super(message);
    this.name = "NonRewindableIamError";
    this.code = code;
  }
}

export interface NonRewindableOidcIdentityRecord {
  readonly issuer: string;
  readonly subject: string;
  readonly principalId: string;
  readonly status: "ACTIVE" | "REVOKED";
  readonly generation: number;
  readonly linkedAt: string;
  readonly revokedAt?: string;
  readonly authorizationReference: string;
}

export interface NonRewindableInstallationTenantBinding {
  readonly tenantId: string;
  readonly status: "BOUND" | "REVOKED";
  readonly generation: number;
  readonly boundAt: string;
  readonly revokedAt?: string;
  readonly authorizationReference: string;
}

export interface NonRewindableMembershipRecord {
  readonly tenantId: string;
  readonly principalId: string;
  readonly status: "ACTIVE" | "REVOKED";
  readonly membershipVersion: number;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly generation: number;
  readonly updatedAt: string;
  readonly revokedAt?: string;
}

export interface NonRewindablePrincipalRevocation {
  readonly principalId: string;
  readonly revokedAt: string;
  readonly generation: number;
  readonly reason: string;
}

export type OidcOperationKind =
  | "BACKFILL"
  | "RECOVERY_REPAIR"
  | "SCHEMA_MIGRATION"
  | "IAM_MUTATION";

export interface NonRewindableOidcApprovalRecord {
  readonly approvalId: string;
  readonly status: "ISSUED" | "CONSUMED" | "REVOKED";
  readonly issuer: string;
  readonly subject: string;
  readonly principalId: string;
  readonly tokenDigest: string;
  readonly applicationId: string;
  readonly installationId: string;
  readonly tenantId: string | null;
  readonly operationId: string;
  readonly operationKind: OidcOperationKind;
  readonly planDigest: string;
  readonly targetDigest: string;
  readonly authorityEpoch: number;
  readonly ledgerHead: string;
  readonly approvalDigest: string;
  readonly signature?: string;
  readonly keyId?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly consumedAt?: string;
  readonly revokedAt?: string;
  readonly generation: number;
}

export interface NonRewindableIamState {
  readonly version: 1;
  readonly applicationId: string;
  readonly installationId: string;
  readonly iamGeneration: number;
  readonly authorityEpoch: number;
  readonly headDigest: string;
  readonly updatedAt: string;
  readonly oidcIdentities: Readonly<Record<string, NonRewindableOidcIdentityRecord>>;
  readonly installationTenantBindings: Readonly<
    Record<string, NonRewindableInstallationTenantBinding>
  >;
  readonly memberships: Readonly<Record<string, NonRewindableMembershipRecord>>;
  readonly revokedPrincipals: Readonly<Record<string, NonRewindablePrincipalRevocation>>;
  readonly operationApprovals: Readonly<Record<string, NonRewindableOidcApprovalRecord>>;
}

export interface DatabaseIamSnapshotToVerify {
  readonly principalId: string;
  readonly tenantId: string;
  readonly membershipActive: boolean;
  readonly membershipVersion: number;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly oidcIssuer?: string;
  readonly oidcSubject?: string;
  readonly dbAuthorityEpoch?: number;
}

function assertSafeId(value: string, label: string): string {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value)) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      `${label} must match ${SAFE_ID_RE.source}`,
    );
  }
  return value;
}

function assertPrincipalId(value: string): string {
  if (
    typeof value !== "string" ||
    !PRINCIPAL_ID_RE.test(value) ||
    value === "pub_default"
  ) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      "principalId must be a valid non-default principal identifier",
    );
  }
  return value;
}

function assertSha256(value: string, label: string): string {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      `${label} must be a 64-char lowercase hex sha256 digest`,
    );
  }
  return value;
}

function assertNonEmptyText(value: string, label: string, maxLen = 512): string {
  if (typeof value !== "string") {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      `${label} must be a string`,
    );
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      `${label} must be 1..${maxLen} characters`,
    );
  }
  return trimmed;
}

function assertCleanStringList(values: readonly string[], label: string): readonly string[] {
  if (!Array.isArray(values)) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      `${label} must be an array`,
    );
  }
  const out = new Set<string>();
  for (const item of values) {
    if (typeof item !== "string" || item.trim() === "" || FORBIDDEN_KEYS.has(item)) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_INVALID_INPUT",
        `${label} contains an invalid entry`,
      );
    }
    out.add(item);
  }
  return Object.freeze([...out].sort());
}

export function oidcIdentityKey(issuer: string, subject: string): string {
  const cleanIssuer = assertNonEmptyText(issuer, "issuer", 2048).replace(/\/+$/, "");
  const cleanSubject = assertNonEmptyText(subject, "subject", 512);
  return `${cleanIssuer}\n${cleanSubject}`;
}

export function membershipKey(tenantId: string, principalId: string): string {
  return `${assertSafeId(tenantId, "tenantId")}\n${assertPrincipalId(principalId)}`;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, val]) => !FORBIDDEN_KEYS.has(key) && val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, val]) => `${JSON.stringify(key)}:${canonicalStringify(val)}`)
    .join(",")}}`;
}

function computeStateHeadDigest(
  stateWithoutHead: Omit<NonRewindableIamState, "headDigest">,
  previousHead: string,
): string {
  return createHash("sha256")
    .update(previousHead)
    .update("\n")
    .update(canonicalStringify(stateWithoutHead))
    .digest("hex");
}

function cloneCleanMap<T>(record: Readonly<Record<string, T>> | undefined): Record<string, T> {
  const out: Record<string, T> = Object.create(null) as Record<string, T>;
  if (!record || typeof record !== "object") return out;
  for (const [k, v] of Object.entries(record)) {
    if (!FORBIDDEN_KEYS.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * External, non-rewindable IAM & authorization authority backed by conditional
 * object-store CAS (S3 Object Lock COMPLIANCE in production).
 *
 * PostgreSQL PITR rewind cannot roll back revocations, membership versions,
 * installation-tenant unbindings, authority epochs, or consumed approvals
 * recorded here.
 */
export class NonRewindableIamAuthority {
  readonly #store: RecoveryAuthorityObjectStore;
  readonly #applicationId: string;
  readonly #installationId: string;
  readonly #stateKey: string;
  readonly #now: () => Date;

  constructor(options: {
    readonly store: RecoveryAuthorityObjectStore;
    readonly applicationId: string;
    readonly installationId: string;
    readonly keyPrefix?: string;
    readonly now?: () => Date;
  }) {
    if (!options?.store) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_INVALID_INPUT",
        "store is required for NonRewindableIamAuthority",
      );
    }
    this.#store = options.store;
    this.#applicationId = assertSafeId(options.applicationId, "applicationId");
    this.#installationId = assertSafeId(options.installationId, "installationId");
    const prefix = (options.keyPrefix ?? "iam-authority").replace(/^\/+|\/+$/g, "");
    this.#stateKey = `${prefix}/${this.#applicationId}/${this.#installationId}/state.json`;
    this.#now = options.now ?? (() => new Date());
  }

  get stateKey(): string {
    return this.#stateKey;
  }

  async initializeIfAbsent(initialAuthorityEpoch = 1): Promise<NonRewindableIamState> {
    if (!Number.isInteger(initialAuthorityEpoch) || initialAuthorityEpoch < 1) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_INVALID_INPUT",
        "initialAuthorityEpoch must be a positive integer",
      );
    }
    const loaded = await this.#readRawState();
    if (loaded) return loaded.state;

    const nowIso = this.#now().toISOString();
    const base: Omit<NonRewindableIamState, "headDigest"> = {
      version: 1,
      applicationId: this.#applicationId,
      installationId: this.#installationId,
      iamGeneration: 1,
      authorityEpoch: initialAuthorityEpoch,
      updatedAt: nowIso,
      oidcIdentities: Object.create(null) as Record<string, NonRewindableOidcIdentityRecord>,
      installationTenantBindings: Object.create(null) as Record<
        string,
        NonRewindableInstallationTenantBinding
      >,
      memberships: Object.create(null) as Record<string, NonRewindableMembershipRecord>,
      revokedPrincipals: Object.create(null) as Record<
        string,
        NonRewindablePrincipalRevocation
      >,
      operationApprovals: Object.create(null) as Record<
        string,
        NonRewindableOidcApprovalRecord
      >,
    };
    const genesisHead = "0".repeat(64);
    const initialState: NonRewindableIamState = Object.freeze({
      ...base,
      headDigest: computeStateHeadDigest(base, genesisHead),
    });
    try {
      await this.#store.putConditionalObject(
        {
          key: this.#stateKey,
          body: Buffer.from(JSON.stringify(initialState), "utf8"),
          contentType: "application/json",
        },
        null,
      );
      return initialState;
    } catch {
      const raced = await this.#readRawState();
      if (raced) return raced.state;
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_UNAVAILABLE",
        "Failed to initialize non-rewindable IAM state",
      );
    }
  }

  async readState(): Promise<NonRewindableIamState> {
    const loaded = await this.#readRawState();
    if (!loaded) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_UNAVAILABLE",
        `Non-rewindable IAM state not initialized at ${this.#stateKey}`,
      );
    }
    return loaded.state;
  }

  async linkOidcIdentity(input: {
    readonly issuer: string;
    readonly subject: string;
    readonly principalId: string;
    readonly authorizationReference: string;
  }): Promise<NonRewindableIamState> {
    const key = oidcIdentityKey(input.issuer, input.subject);
    const cleanIssuer = assertNonEmptyText(input.issuer, "issuer", 2048).replace(/\/+$/, "");
    const cleanSubject = assertNonEmptyText(input.subject, "subject", 512);
    const principalId = assertPrincipalId(input.principalId);
    const authRef = assertNonEmptyText(input.authorizationReference, "authorizationReference", 256);

    return this.#mutateState((state, nextGen, nowIso) => {
      if (state.revokedPrincipals[principalId]) {
        throw new NonRewindableIamError(
          "PRINCIPAL_REVOKED",
          `Principal ${principalId} is revoked and cannot be linked`,
        );
      }
      const existing = state.oidcIdentities[key];
      if (existing && existing.status === "REVOKED") {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_REVOKED",
          "Revoked OIDC identity links are immutable and cannot be un-revoked",
        );
      }
      if (existing && existing.principalId !== principalId) {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_MISMATCH",
          "OIDC identity is already linked to a different principal",
        );
      }
      const oidcIdentities = cloneCleanMap(state.oidcIdentities);
      oidcIdentities[key] = Object.freeze({
        issuer: cleanIssuer,
        subject: cleanSubject,
        principalId,
        status: "ACTIVE",
        generation: nextGen,
        linkedAt: existing?.linkedAt ?? nowIso,
        authorizationReference: authRef,
      });
      return { ...state, oidcIdentities };
    });
  }

  async revokeOidcIdentity(input: {
    readonly issuer: string;
    readonly subject: string;
    readonly authorizationReference: string;
  }): Promise<NonRewindableIamState> {
    const key = oidcIdentityKey(input.issuer, input.subject);
    const authRef = assertNonEmptyText(input.authorizationReference, "authorizationReference", 256);

    return this.#mutateState((state, nextGen, nowIso) => {
      const existing = state.oidcIdentities[key];
      if (!existing) {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_NOT_FOUND",
          "Cannot revoke unknown OIDC identity",
        );
      }
      const oidcIdentities = cloneCleanMap(state.oidcIdentities);
      oidcIdentities[key] = Object.freeze({
        ...existing,
        status: "REVOKED",
        generation: nextGen,
        revokedAt: existing.revokedAt ?? nowIso,
        authorizationReference: authRef,
      });
      return { ...state, oidcIdentities };
    });
  }

  async bindInstallationTenant(input: {
    readonly tenantId: string;
    readonly authorizationReference: string;
  }): Promise<NonRewindableIamState> {
    const tenantId = assertSafeId(input.tenantId, "tenantId");
    const authRef = assertNonEmptyText(input.authorizationReference, "authorizationReference", 256);

    return this.#mutateState((state, nextGen, nowIso) => {
      const existing = state.installationTenantBindings[tenantId];
      if (existing && existing.status === "REVOKED") {
        throw new NonRewindableIamError(
          "INSTALLATION_TENANT_REVOKED",
          `Installation-tenant binding for ${tenantId} was revoked and cannot be reopened`,
        );
      }
      const installationTenantBindings = cloneCleanMap(state.installationTenantBindings);
      installationTenantBindings[tenantId] = Object.freeze({
        tenantId,
        status: "BOUND",
        generation: nextGen,
        boundAt: existing?.boundAt ?? nowIso,
        authorizationReference: authRef,
      });
      return { ...state, installationTenantBindings };
    });
  }

  async revokeInstallationTenant(input: {
    readonly tenantId: string;
    readonly authorizationReference: string;
  }): Promise<NonRewindableIamState> {
    const tenantId = assertSafeId(input.tenantId, "tenantId");
    const authRef = assertNonEmptyText(input.authorizationReference, "authorizationReference", 256);

    return this.#mutateState((state, nextGen, nowIso) => {
      const existing = state.installationTenantBindings[tenantId];
      const installationTenantBindings = cloneCleanMap(state.installationTenantBindings);
      installationTenantBindings[tenantId] = Object.freeze({
        tenantId,
        status: "REVOKED",
        generation: nextGen,
        boundAt: existing?.boundAt ?? nowIso,
        revokedAt: existing?.revokedAt ?? nowIso,
        authorizationReference: authRef,
      });
      return { ...state, installationTenantBindings };
    });
  }

  async upsertMembership(input: {
    readonly tenantId: string;
    readonly principalId: string;
    readonly roles: readonly string[];
    readonly permissions: readonly string[];
    readonly membershipVersion?: number;
  }): Promise<NonRewindableIamState> {
    const tenantId = assertSafeId(input.tenantId, "tenantId");
    const principalId = assertPrincipalId(input.principalId);
    const roles = assertCleanStringList(input.roles, "roles");
    const permissions = assertCleanStringList(input.permissions, "permissions");
    const mKey = membershipKey(tenantId, principalId);

    return this.#mutateState((state, nextGen, nowIso) => {
      if (state.revokedPrincipals[principalId]) {
        throw new NonRewindableIamError(
          "PRINCIPAL_REVOKED",
          `Principal ${principalId} is revoked`,
        );
      }
      const existing = state.memberships[mKey];
      const nextVersion = Math.max(
        (existing?.membershipVersion ?? 0) + 1,
        input.membershipVersion ?? 1,
      );
      const memberships = cloneCleanMap(state.memberships);
      memberships[mKey] = Object.freeze({
        tenantId,
        principalId,
        status: "ACTIVE",
        membershipVersion: nextVersion,
        roles,
        permissions,
        generation: nextGen,
        updatedAt: nowIso,
      });
      return { ...state, memberships };
    });
  }

  async revokeMembership(input: {
    readonly tenantId: string;
    readonly principalId: string;
    readonly minMembershipVersion?: number;
  }): Promise<NonRewindableIamState> {
    const tenantId = assertSafeId(input.tenantId, "tenantId");
    const principalId = assertPrincipalId(input.principalId);
    const mKey = membershipKey(tenantId, principalId);

    return this.#mutateState((state, nextGen, nowIso) => {
      const existing = state.memberships[mKey];
      const nextVersion = Math.max(
        (existing?.membershipVersion ?? 0) + 1,
        input.minMembershipVersion ?? 1,
      );
      const memberships = cloneCleanMap(state.memberships);
      memberships[mKey] = Object.freeze({
        tenantId,
        principalId,
        status: "REVOKED",
        membershipVersion: nextVersion,
        roles: Object.freeze([]),
        permissions: Object.freeze([]),
        generation: nextGen,
        updatedAt: nowIso,
        revokedAt: nowIso,
      });
      return { ...state, memberships };
    });
  }

  async revokePrincipal(input: {
    readonly principalId: string;
    readonly reason: string;
  }): Promise<NonRewindableIamState> {
    const principalId = assertPrincipalId(input.principalId);
    const reason = assertNonEmptyText(input.reason, "reason", 256);

    return this.#mutateState((state, nextGen, nowIso) => {
      const revokedPrincipals = cloneCleanMap(state.revokedPrincipals);
      revokedPrincipals[principalId] = Object.freeze({
        principalId,
        revokedAt: nowIso,
        generation: nextGen,
        reason,
      });
      const memberships = cloneCleanMap(state.memberships);
      for (const [k, rec] of Object.entries(memberships)) {
        if (rec.principalId === principalId && rec.status !== "REVOKED") {
          memberships[k] = Object.freeze({
            ...rec,
            status: "REVOKED",
            membershipVersion: rec.membershipVersion + 1,
            roles: Object.freeze([]),
            permissions: Object.freeze([]),
            generation: nextGen,
            updatedAt: nowIso,
            revokedAt: nowIso,
          });
        }
      }
      return { ...state, revokedPrincipals, memberships };
    });
  }

  async advanceAuthorityEpoch(nextEpoch: number): Promise<NonRewindableIamState> {
    if (!Number.isInteger(nextEpoch) || nextEpoch < 1) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_INVALID_INPUT",
        "nextEpoch must be a positive integer",
      );
    }
    return this.#mutateState((state) => {
      if (nextEpoch <= state.authorityEpoch) {
        throw new NonRewindableIamError(
          "PG_IAM_REWIND_DETECTED",
          `Cannot rewind authorityEpoch from ${state.authorityEpoch} to ${nextEpoch}`,
        );
      }
      return { ...state, authorityEpoch: nextEpoch };
    });
  }

  async recordOperationApproval(
    approval: Omit<NonRewindableOidcApprovalRecord, "generation">,
  ): Promise<NonRewindableIamState> {
    assertSafeId(approval.approvalId, "approvalId");
    assertPrincipalId(approval.principalId);
    assertSha256(approval.tokenDigest, "tokenDigest");
    assertSha256(approval.planDigest, "planDigest");
    assertSha256(approval.targetDigest, "targetDigest");
    assertSha256(approval.approvalDigest, "approvalDigest");
    if (
      approval.applicationId !== this.#applicationId ||
      approval.installationId !== this.#installationId
    ) {
      throw new NonRewindableIamError(
        "APPROVAL_BINDING_MISMATCH",
        "Approval applicationId/installationId does not match authority scope",
      );
    }

    return this.#mutateState((state, nextGen) => {
      if (state.operationApprovals[approval.approvalId]) {
        throw new NonRewindableIamError(
          "IAM_AUTHORITY_INVALID_INPUT",
          `Approval ${approval.approvalId} already exists`,
        );
      }
      if (approval.authorityEpoch !== state.authorityEpoch) {
        throw new NonRewindableIamError(
          "AUTHORITY_EPOCH_MISMATCH",
          `Approval epoch ${approval.authorityEpoch} does not match current epoch ${state.authorityEpoch}`,
        );
      }
      const operationApprovals = cloneCleanMap(state.operationApprovals);
      operationApprovals[approval.approvalId] = Object.freeze({
        ...approval,
        generation: nextGen,
      });
      return { ...state, operationApprovals };
    });
  }

  async consumeOperationApproval(input: {
    readonly approvalId: string;
    readonly verifyBeforeConsume: (
      record: NonRewindableOidcApprovalRecord,
      state: NonRewindableIamState,
    ) => void;
  }): Promise<NonRewindableOidcApprovalRecord> {
    const approvalId = assertSafeId(input.approvalId, "approvalId");
    let consumedRecord: NonRewindableOidcApprovalRecord | null = null;

    await this.#mutateState((state, nextGen, nowIso) => {
      const record = state.operationApprovals[approvalId];
      if (!record) {
        throw new NonRewindableIamError(
          "APPROVAL_NOT_FOUND",
          `Operation approval ${approvalId} does not exist`,
        );
      }
      if (record.status === "CONSUMED") {
        throw new NonRewindableIamError(
          "APPROVAL_ALREADY_CONSUMED",
          `Operation approval ${approvalId} has already been consumed`,
        );
      }
      if (record.status === "REVOKED") {
        throw new NonRewindableIamError(
          "APPROVAL_REVOKED",
          `Operation approval ${approvalId} has been revoked`,
        );
      }
      input.verifyBeforeConsume(record, state);

      const updated: NonRewindableOidcApprovalRecord = Object.freeze({
        ...record,
        status: "CONSUMED",
        consumedAt: nowIso,
        generation: nextGen,
      });
      consumedRecord = updated;
      const operationApprovals = cloneCleanMap(state.operationApprovals);
      operationApprovals[approvalId] = updated;
      return { ...state, operationApprovals };
    });

    if (!consumedRecord) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_UNAVAILABLE",
        "Failed to persist consumed operation approval",
      );
    }
    return consumedRecord;
  }

  async revokeOperationApproval(approvalId: string): Promise<NonRewindableIamState> {
    const cleanId = assertSafeId(approvalId, "approvalId");
    return this.#mutateState((state, nextGen, nowIso) => {
      const record = state.operationApprovals[cleanId];
      if (!record) {
        throw new NonRewindableIamError(
          "APPROVAL_NOT_FOUND",
          `Operation approval ${cleanId} does not exist`,
        );
      }
      if (record.status === "CONSUMED") {
        throw new NonRewindableIamError(
          "APPROVAL_ALREADY_CONSUMED",
          `Operation approval ${cleanId} is already consumed`,
        );
      }
      const operationApprovals = cloneCleanMap(state.operationApprovals);
      operationApprovals[cleanId] = Object.freeze({
        ...record,
        status: "REVOKED",
        revokedAt: record.revokedAt ?? nowIso,
        generation: nextGen,
      });
      return { ...state, operationApprovals };
    });
  }

  /**
   * Verifies a PostgreSQL IAM snapshot against the non-rewindable external
   * authority state. Fails closed on PITR rewind, revoked principal/OIDC link,
   * revoked installation-tenant binding, revoked membership, permission drift,
   * or stale authority epoch.
   */
  verifyDatabaseIamSnapshot(
    state: NonRewindableIamState,
    snapshot: DatabaseIamSnapshotToVerify,
  ): void {
    const principalId = assertPrincipalId(snapshot.principalId);
    const tenantId = assertSafeId(snapshot.tenantId, "tenantId");

    if (state.revokedPrincipals[principalId]) {
      throw new NonRewindableIamError(
        "PRINCIPAL_REVOKED",
        `Principal ${principalId} is revoked in non-rewindable authority`,
      );
    }

    if (
      snapshot.dbAuthorityEpoch !== undefined &&
      snapshot.dbAuthorityEpoch < state.authorityEpoch
    ) {
      throw new NonRewindableIamError(
        "PG_IAM_REWIND_DETECTED",
        `Database authority epoch ${snapshot.dbAuthorityEpoch} trails non-rewindable epoch ${state.authorityEpoch}`,
      );
    }

    const binding = state.installationTenantBindings[tenantId];
    if (!binding) {
      throw new NonRewindableIamError(
        "INSTALLATION_TENANT_UNBOUND",
        `Tenant ${tenantId} is not bound in non-rewindable installation authority`,
      );
    }
    if (binding.status === "REVOKED") {
      throw new NonRewindableIamError(
        "INSTALLATION_TENANT_REVOKED",
        `Tenant ${tenantId} binding was revoked in non-rewindable authority`,
      );
    }

    if (snapshot.oidcIssuer !== undefined || snapshot.oidcSubject !== undefined) {
      if (!snapshot.oidcIssuer || !snapshot.oidcSubject) {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_MISMATCH",
          "Both oidcIssuer and oidcSubject are required when verifying OIDC binding",
        );
      }
      const oKey = oidcIdentityKey(snapshot.oidcIssuer, snapshot.oidcSubject);
      const oidcRecord = state.oidcIdentities[oKey];
      if (!oidcRecord) {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_NOT_FOUND",
          "OIDC identity is not linked in non-rewindable authority",
        );
      }
      if (oidcRecord.status === "REVOKED") {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_REVOKED",
          "OIDC identity was revoked in non-rewindable authority (PITR-protected)",
        );
      }
      if (oidcRecord.principalId !== principalId) {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_MISMATCH",
          "OIDC identity principal does not match non-rewindable authority",
        );
      }
    }

    const mKey = membershipKey(tenantId, principalId);
    const membership = state.memberships[mKey];
    if (!membership) {
      throw new NonRewindableIamError(
        "MEMBERSHIP_NOT_FOUND",
        `Membership for ${principalId} in ${tenantId} is absent from non-rewindable authority`,
      );
    }
    if (membership.status === "REVOKED") {
      throw new NonRewindableIamError(
        "MEMBERSHIP_REVOKED",
        `Membership for ${principalId} in ${tenantId} is revoked in non-rewindable authority`,
      );
    }
    if (!snapshot.membershipActive) {
      throw new NonRewindableIamError(
        "MEMBERSHIP_REVOKED",
        `Membership for ${principalId} in ${tenantId} is inactive in database`,
      );
    }
    if (snapshot.membershipVersion < membership.membershipVersion) {
      throw new NonRewindableIamError(
        "PG_IAM_REWIND_DETECTED",
        `Database membership_version ${snapshot.membershipVersion} trails non-rewindable version ${membership.membershipVersion}`,
      );
    }

    const authoritativePerms = new Set(membership.permissions);
    for (const perm of snapshot.permissions) {
      if (!authoritativePerms.has(perm)) {
        throw new NonRewindableIamError(
          "MEMBERSHIP_PERMISSION_DRIFT",
          `Database membership grants permission '${perm}' not present in non-rewindable authority`,
        );
      }
    }
  }

  async assertDatabaseSnapshotCurrent(
    snapshot: DatabaseIamSnapshotToVerify,
  ): Promise<NonRewindableIamState> {
    const state = await this.readState();
    this.verifyDatabaseIamSnapshot(state, snapshot);
    return state;
  }

  async #readRawState(): Promise<{ state: NonRewindableIamState; etag: string } | null> {
    let raw: { body: Buffer; etag: string } | null;
    try {
      raw = await this.#store.readConditionalObject(this.#stateKey, MAX_STATE_BYTES);
    } catch (error) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_UNAVAILABLE",
        `Failed to read non-rewindable IAM state: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
    if (!raw) return null;

    let parsed: NonRewindableIamState;
    try {
      parsed = JSON.parse(raw.body.toString("utf8")) as NonRewindableIamState;
    } catch {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_CORRUPT",
        "Non-rewindable IAM state JSON is corrupt",
      );
    }
    if (
      parsed.version !== 1 ||
      parsed.applicationId !== this.#applicationId ||
      parsed.installationId !== this.#installationId ||
      !Number.isInteger(parsed.iamGeneration) ||
      parsed.iamGeneration < 1 ||
      !Number.isInteger(parsed.authorityEpoch) ||
      parsed.authorityEpoch < 1 ||
      !SHA256_HEX_RE.test(parsed.headDigest)
    ) {
      throw new NonRewindableIamError(
        "IAM_AUTHORITY_CORRUPT",
        "Non-rewindable IAM state failed structural integrity validation",
      );
    }
    return { state: parsed, etag: raw.etag };
  }

  async #mutateState(
    mutator: (
      current: NonRewindableIamState,
      nextGeneration: number,
      nowIso: string,
    ) => NonRewindableIamState,
  ): Promise<NonRewindableIamState> {
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const loaded = await this.#readRawState();
      if (!loaded) {
        await this.initializeIfAbsent(1);
        continue;
      }
      const nextGeneration = loaded.state.iamGeneration + 1;
      const nowIso = this.#now().toISOString();
      const updated = mutator(loaded.state, nextGeneration, nowIso);
      const withoutHead: Omit<NonRewindableIamState, "headDigest"> = {
        version: 1,
        applicationId: this.#applicationId,
        installationId: this.#installationId,
        iamGeneration: nextGeneration,
        authorityEpoch: updated.authorityEpoch,
        updatedAt: nowIso,
        oidcIdentities: updated.oidcIdentities,
        installationTenantBindings: updated.installationTenantBindings,
        memberships: updated.memberships,
        revokedPrincipals: updated.revokedPrincipals,
        operationApprovals: updated.operationApprovals,
      };
      const nextState: NonRewindableIamState = Object.freeze({
        ...withoutHead,
        headDigest: computeStateHeadDigest(withoutHead, loaded.state.headDigest),
      });

      try {
        await this.#store.putConditionalObject(
          {
            key: this.#stateKey,
            body: Buffer.from(JSON.stringify(nextState), "utf8"),
            contentType: "application/json",
          },
          loaded.etag,
        );
        return nextState;
      } catch (error) {
        if (error instanceof NonRewindableIamError) {
          throw error;
        }
        if (attempt === MAX_CAS_RETRIES - 1) {
          throw new NonRewindableIamError(
            "IAM_AUTHORITY_CAS_CONFLICT",
            `CAS conflict updating non-rewindable IAM authority after ${MAX_CAS_RETRIES} attempts`,
          );
        }
      }
    }
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_CAS_CONFLICT",
      "CAS retry loop exhausted",
    );
  }
}

export function createApprovalId(): string {
  return randomUUID();
}
