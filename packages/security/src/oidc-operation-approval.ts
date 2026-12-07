import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import {
  NonRewindableIamAuthority,
  NonRewindableIamError,
  createApprovalId,
  oidcIdentityKey,
  type NonRewindableIamState,
  type NonRewindableOidcApprovalRecord,
  type OidcOperationKind,
} from "./non-rewindable-iam-authority";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_TTL_MS = 15 * 60 * 1000;

export interface OidcOperationActor {
  readonly issuer: string;
  readonly subject: string;
  readonly principalId: string;
  /** SHA-256 hex digest of the live OIDC access token used for this approval. */
  readonly tokenDigest: string;
}

export interface OidcOperationBinding {
  readonly applicationId: string;
  readonly installationId: string;
  readonly tenantId: string | null;
  readonly operationId: string;
  readonly operationKind: OidcOperationKind;
  readonly planDigest: string;
  readonly targetDigest: string;
  readonly authorityEpoch: number;
  readonly ledgerHead: string;
}

export interface OidcApprovalSigningKey {
  readonly keyId: string;
  readonly privateKeyPem: string;
}

export interface OidcApprovalVerificationKey {
  readonly keyId: string;
  readonly publicKeyPem: string;
}

export type LiveOidcActorVerifier = (
  actor: OidcOperationActor,
  expected: OidcOperationBinding,
) => Promise<{ readonly active: boolean; readonly reason?: string }>;

function normalizeIssuer(issuer: string): string {
  const trimmed = issuer.trim().replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed.length > 2048 || !trimmed.includes("://")) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      "OIDC issuer must be a valid URL",
    );
  }
  return trimmed;
}

function assertSha256Hex(value: string, label: string): string {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      `${label} must be a 64-char lowercase hex sha256 digest`,
    );
  }
  return value;
}

export function hashOidcTokenForApproval(rawAccessToken: string): string {
  if (typeof rawAccessToken !== "string" || rawAccessToken.trim() === "") {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      "rawAccessToken must be non-empty",
    );
  }
  return createHash("sha256").update(rawAccessToken, "utf8").digest("hex");
}

export function computeOidcApprovalDigest(payload: {
  readonly approvalId: string;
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
  readonly issuedAt: string;
  readonly expiresAt: string;
}): string {
  const canonical = JSON.stringify({
    approvalId: payload.approvalId,
    applicationId: payload.applicationId,
    authorityEpoch: payload.authorityEpoch,
    expiresAt: payload.expiresAt,
    installationId: payload.installationId,
    issuedAt: payload.issuedAt,
    issuer: normalizeIssuer(payload.issuer),
    ledgerHead: payload.ledgerHead,
    operationId: payload.operationId,
    operationKind: payload.operationKind,
    planDigest: payload.planDigest,
    principalId: payload.principalId,
    subject: payload.subject,
    targetDigest: payload.targetDigest,
    tenantId: payload.tenantId,
    tokenDigest: payload.tokenDigest,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Issues and persists an exact, single-use, OIDC-bound operation approval in
 * the non-rewindable external IAM authority.
 */
export async function issueOidcOperationApproval(input: {
  readonly authority: NonRewindableIamAuthority;
  readonly actor: OidcOperationActor;
  readonly binding: OidcOperationBinding;
  readonly ttlMs?: number;
  readonly maxTtlMs?: number;
  readonly signingKey?: OidcApprovalSigningKey;
  readonly liveVerifier?: LiveOidcActorVerifier;
  readonly now?: () => Date;
}): Promise<NonRewindableOidcApprovalRecord> {
  const nowFn = input.now ?? (() => new Date());
  const now = nowFn();
  const maxTtl = input.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
  const ttlMs = input.ttlMs ?? 5 * 60 * 1000;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > maxTtl) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      `Approval ttlMs must be in (0, ${maxTtl}]`,
    );
  }

  const issuer = normalizeIssuer(input.actor.issuer);
  const subject = input.actor.subject.trim();
  const tokenDigest = assertSha256Hex(input.actor.tokenDigest, "tokenDigest");
  assertSha256Hex(input.binding.planDigest, "planDigest");
  assertSha256Hex(input.binding.targetDigest, "targetDigest");
  if (!input.binding.ledgerHead || input.binding.ledgerHead.trim() === "") {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_INVALID_INPUT",
      "ledgerHead is required for OIDC operation approval",
    );
  }

  // Ensure actor OIDC link & principal are active in non-rewindable authority
  const state = await input.authority.readState();
  if (state.revokedPrincipals[input.actor.principalId]) {
    throw new NonRewindableIamError(
      "PRINCIPAL_REVOKED",
      `Approving principal ${input.actor.principalId} is revoked`,
    );
  }
  const oKey = oidcIdentityKey(issuer, subject);
  const oidcRec = state.oidcIdentities[oKey];
  if (!oidcRec) {
    throw new NonRewindableIamError(
      "OIDC_IDENTITY_NOT_FOUND",
      "Approving OIDC identity is not linked in non-rewindable authority",
    );
  }
  if (oidcRec.status === "REVOKED") {
    throw new NonRewindableIamError(
      "OIDC_IDENTITY_REVOKED",
      "Approving OIDC identity is revoked",
    );
  }
  if (oidcRec.principalId !== input.actor.principalId) {
    throw new NonRewindableIamError(
      "OIDC_IDENTITY_MISMATCH",
      "Approving OIDC identity does not match principalId",
    );
  }

  if (input.liveVerifier) {
    const live = await input.liveVerifier(
      { ...input.actor, issuer, subject, tokenDigest },
      input.binding,
    );
    if (!live.active) {
      throw new NonRewindableIamError(
        "OIDC_IDENTITY_REVOKED",
        live.reason ?? "Live OIDC verification rejected approving actor",
      );
    }
  }

  const approvalId = createApprovalId();
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const approvalDigest = computeOidcApprovalDigest({
    approvalId,
    issuer,
    subject,
    principalId: input.actor.principalId,
    tokenDigest,
    applicationId: input.binding.applicationId,
    installationId: input.binding.installationId,
    tenantId: input.binding.tenantId,
    operationId: input.binding.operationId,
    operationKind: input.binding.operationKind,
    planDigest: input.binding.planDigest,
    targetDigest: input.binding.targetDigest,
    authorityEpoch: input.binding.authorityEpoch,
    ledgerHead: input.binding.ledgerHead,
    issuedAt,
    expiresAt,
  });

  let signature: string | undefined;
  let keyId: string | undefined;
  if (input.signingKey) {
    const privateKey = createPrivateKey(input.signingKey.privateKeyPem);
    signature = sign(null, Buffer.from(approvalDigest, "utf8"), privateKey).toString(
      "base64url",
    );
    keyId = input.signingKey.keyId;
  }

  const nextState = await input.authority.recordOperationApproval({
    approvalId,
    status: "ISSUED",
    issuer,
    subject,
    principalId: input.actor.principalId,
    tokenDigest,
    applicationId: input.binding.applicationId,
    installationId: input.binding.installationId,
    tenantId: input.binding.tenantId,
    operationId: input.binding.operationId,
    operationKind: input.binding.operationKind,
    planDigest: input.binding.planDigest,
    targetDigest: input.binding.targetDigest,
    authorityEpoch: input.binding.authorityEpoch,
    ledgerHead: input.binding.ledgerHead,
    approvalDigest,
    ...(signature !== undefined ? { signature } : {}),
    ...(keyId !== undefined ? { keyId } : {}),
    issuedAt,
    expiresAt,
  });

  const stored = nextState.operationApprovals[approvalId];
  if (!stored) {
    throw new NonRewindableIamError(
      "IAM_AUTHORITY_UNAVAILABLE",
      "Recorded approval missing from returned state",
    );
  }
  return stored;
}

/**
 * Verifies an OIDC-bound operation approval against exact expected actor,
 * operation scope/digests, non-rewindable authority epoch, live OIDC state,
 * optional Ed25519 signature, and expiry, then atomically consumes it via CAS.
 */
export async function verifyAndConsumeOidcOperationApproval(input: {
  readonly authority: NonRewindableIamAuthority;
  readonly approvalId: string;
  readonly expectedActor: OidcOperationActor;
  readonly expectedBinding: OidcOperationBinding;
  readonly verificationKeys?: readonly OidcApprovalVerificationKey[];
  readonly liveVerifier?: LiveOidcActorVerifier;
  readonly now?: () => Date;
}): Promise<NonRewindableOidcApprovalRecord> {
  const nowFn = input.now ?? (() => new Date());
  const expectedIssuer = normalizeIssuer(input.expectedActor.issuer);
  const expectedSubject = input.expectedActor.subject.trim();
  const expectedTokenDigest = assertSha256Hex(
    input.expectedActor.tokenDigest,
    "tokenDigest",
  );

  // Live OIDC re-verification before consuming approval
  if (input.liveVerifier) {
    const live = await input.liveVerifier(
      {
        ...input.expectedActor,
        issuer: expectedIssuer,
        subject: expectedSubject,
        tokenDigest: expectedTokenDigest,
      },
      input.expectedBinding,
    );
    if (!live.active) {
      throw new NonRewindableIamError(
        "OIDC_IDENTITY_REVOKED",
        live.reason ?? "Live OIDC session/token is no longer active",
      );
    }
  }

  return input.authority.consumeOperationApproval({
    approvalId: input.approvalId,
    verifyBeforeConsume: (
      record: NonRewindableOidcApprovalRecord,
      state: NonRewindableIamState,
    ) => {
      const nowMs = nowFn().getTime();
      const expiresMs = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
        throw new NonRewindableIamError(
          "APPROVAL_EXPIRED",
          `Operation approval ${record.approvalId} expired at ${record.expiresAt}`,
        );
      }

      if (state.revokedPrincipals[record.principalId]) {
        throw new NonRewindableIamError(
          "PRINCIPAL_REVOKED",
          `Approving principal ${record.principalId} is revoked`,
        );
      }

      const oKey = oidcIdentityKey(record.issuer, record.subject);
      const oidcRec = state.oidcIdentities[oKey];
      if (!oidcRec || oidcRec.status !== "ACTIVE") {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_REVOKED",
          "Approving OIDC identity is revoked or unlinked in non-rewindable authority",
        );
      }
      if (oidcRec.principalId !== record.principalId) {
        throw new NonRewindableIamError(
          "OIDC_IDENTITY_MISMATCH",
          "Approving OIDC identity principal mismatch",
        );
      }

      if (record.authorityEpoch !== state.authorityEpoch) {
        throw new NonRewindableIamError(
          "AUTHORITY_EPOCH_MISMATCH",
          `Approval epoch ${record.authorityEpoch} does not match current epoch ${state.authorityEpoch}`,
        );
      }

      if (
        record.issuer !== expectedIssuer ||
        record.subject !== expectedSubject ||
        record.principalId !== input.expectedActor.principalId ||
        record.tokenDigest !== expectedTokenDigest
      ) {
        throw new NonRewindableIamError(
          "APPROVAL_BINDING_MISMATCH",
          "Approval OIDC actor does not match executing actor",
        );
      }

      const b = input.expectedBinding;
      if (
        record.applicationId !== b.applicationId ||
        record.installationId !== b.installationId ||
        record.tenantId !== b.tenantId ||
        record.operationId !== b.operationId ||
        record.operationKind !== b.operationKind ||
        record.planDigest !== b.planDigest ||
        record.targetDigest !== b.targetDigest ||
        record.authorityEpoch !== b.authorityEpoch ||
        record.ledgerHead !== b.ledgerHead
      ) {
        throw new NonRewindableIamError(
          "APPROVAL_BINDING_MISMATCH",
          "Approval scope or cryptographic digests do not match expected operation",
        );
      }

      const recomputedDigest = computeOidcApprovalDigest({
        approvalId: record.approvalId,
        issuer: record.issuer,
        subject: record.subject,
        principalId: record.principalId,
        tokenDigest: record.tokenDigest,
        applicationId: record.applicationId,
        installationId: record.installationId,
        tenantId: record.tenantId,
        operationId: record.operationId,
        operationKind: record.operationKind,
        planDigest: record.planDigest,
        targetDigest: record.targetDigest,
        authorityEpoch: record.authorityEpoch,
        ledgerHead: record.ledgerHead,
        issuedAt: record.issuedAt,
        expiresAt: record.expiresAt,
      });
      if (recomputedDigest !== record.approvalDigest) {
        throw new NonRewindableIamError(
          "APPROVAL_BINDING_MISMATCH",
          "Approval digest failed canonical recomputation",
        );
      }

      if (input.verificationKeys && input.verificationKeys.length > 0) {
        if (!record.signature || !record.keyId) {
          throw new NonRewindableIamError(
            "APPROVAL_BINDING_MISMATCH",
            "Approval signature is required when verificationKeys are configured",
          );
        }
        const matchedKey = input.verificationKeys.find(
          (k) => k.keyId === record.keyId,
        );
        if (!matchedKey) {
          throw new NonRewindableIamError(
            "APPROVAL_BINDING_MISMATCH",
            `Unknown approval signing keyId '${record.keyId}'`,
          );
        }
        const publicKey = createPublicKey(matchedKey.publicKeyPem);
        const valid = verify(
          null,
          Buffer.from(record.approvalDigest, "utf8"),
          publicKey,
          Buffer.from(record.signature, "base64url"),
        );
        if (!valid) {
          throw new NonRewindableIamError(
            "APPROVAL_BINDING_MISMATCH",
            "Approval Ed25519 signature verification failed",
          );
        }
      }
    },
  });
}
