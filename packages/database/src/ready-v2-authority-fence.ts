import {
  NonRewindableIamAuthority,
  NonRewindableIamError,
  membershipKey,
  oidcIdentityKey,
  type ObjectStoreRecoveryAuthority,
} from "@vibress/security";
import {
  ReadyV2AuthorityDeniedError,
  type CommitBoundaryAuthorityInput,
  type CommitBoundaryAuthorityValidator,
  type ReadyV2AuthorityFence,
  type ReadyV2AuthorityFenceInput,
  type ReadyV2AuthorityFenceResult,
} from "@vibress/tenancy";
import type { RegistryQueryable } from "./platform-application-registry";

export interface PostgresReadyV2AuthorityFenceOptions {
  readonly iamAuthority: NonRewindableIamAuthority;
  readonly membershipReader: RegistryQueryable;
  readonly installationTenantReader?: RegistryQueryable;
  readonly recoveryAuthority?: ObjectStoreRecoveryAuthority;
  readonly now?: () => Date;
}

function mapIamErrorToReadyV2(error: unknown): ReadyV2AuthorityDeniedError {
  if (error instanceof ReadyV2AuthorityDeniedError) {
    return error;
  }
  if (error instanceof NonRewindableIamError) {
    switch (error.code) {
      case "INSTALLATION_TENANT_UNBOUND":
      case "INSTALLATION_TENANT_REVOKED":
        return new ReadyV2AuthorityDeniedError(
          "READY_V2_INSTALLATION_UNBOUND",
          error.message,
        );
      case "OIDC_IDENTITY_NOT_FOUND":
      case "OIDC_IDENTITY_REVOKED":
      case "OIDC_IDENTITY_MISMATCH":
        return new ReadyV2AuthorityDeniedError(
          "READY_V2_OIDC_REVOKED",
          error.message,
        );
      case "PG_IAM_REWIND_DETECTED":
      case "AUTHORITY_EPOCH_MISMATCH":
        return new ReadyV2AuthorityDeniedError(
          "READY_V2_EPOCH_STALE",
          error.message,
        );
      case "PRINCIPAL_REVOKED":
      case "MEMBERSHIP_NOT_FOUND":
      case "MEMBERSHIP_REVOKED":
      case "MEMBERSHIP_PERMISSION_DRIFT":
        return new ReadyV2AuthorityDeniedError(
          "READY_V2_MEMBERSHIP_REVOKED",
          error.message,
        );
      default:
        return new ReadyV2AuthorityDeniedError(
          "READY_V2_AUTHORITY_UNAVAILABLE",
          error.message,
        );
    }
  }
  return new ReadyV2AuthorityDeniedError(
    "READY_V2_AUTHORITY_UNAVAILABLE",
    error instanceof Error ? error.message : "authority check failed",
  );
}

/**
 * D-01 Option B generic READY V2 principal+application+installation+tenant+epoch
 * fence and pre-COMMIT authority revalidator.
 *
 * Combines PostgreSQL membership/binding state (read via dedicated non-owner
 * reader credentials, preserving 0054/0071 runtime isolation) with the
 * non-rewindable external IAM authority and optional recovery authority.
 */
export class PostgresReadyV2AuthorityFence
  implements ReadyV2AuthorityFence, CommitBoundaryAuthorityValidator
{
  readonly #iamAuthority: NonRewindableIamAuthority;
  readonly #membershipReader: RegistryQueryable;
  readonly #installationTenantReader: RegistryQueryable;
  readonly #recoveryAuthority: ObjectStoreRecoveryAuthority | undefined;
  readonly #now: () => Date;

  constructor(options: PostgresReadyV2AuthorityFenceOptions) {
    this.#iamAuthority = options.iamAuthority;
    this.#membershipReader = options.membershipReader;
    this.#installationTenantReader =
      options.installationTenantReader ?? options.membershipReader;
    this.#recoveryAuthority = options.recoveryAuthority;
    this.#now = options.now ?? (() => new Date());
  }

  async assertReadyV2(
    input: ReadyV2AuthorityFenceInput,
  ): Promise<ReadyV2AuthorityFenceResult> {
    try {
      const state = await this.#iamAuthority.readState();
      if (
        state.applicationId !== input.applicationId ||
        state.installationId !== input.installationId
      ) {
        throw new ReadyV2AuthorityDeniedError(
          "READY_V2_INSTALLATION_UNBOUND",
          "IAM authority scope does not match applicationId/installationId",
        );
      }

      if (this.#recoveryAuthority) {
        const recovery = await this.#recoveryAuthority.recoveryState();
        if (!recovery || recovery.revoked || recovery.state !== "ACTIVE") {
          throw new ReadyV2AuthorityDeniedError(
            "READY_V2_AUTHORITY_UNAVAILABLE",
            `Recovery authority is not ACTIVE (state=${recovery?.state ?? "MISSING"})`,
          );
        }
        if (Number(recovery.activeEpoch) !== state.authorityEpoch) {
          throw new ReadyV2AuthorityDeniedError(
            "READY_V2_EPOCH_STALE",
            `Recovery epoch ${recovery.activeEpoch} != IAM authority epoch ${state.authorityEpoch}`,
          );
        }
      }

      if (
        input.expectedAuthorityEpoch !== undefined &&
        input.expectedAuthorityEpoch !== state.authorityEpoch
      ) {
        throw new ReadyV2AuthorityDeniedError(
          "READY_V2_EPOCH_STALE",
          `Expected authority epoch ${input.expectedAuthorityEpoch} != current ${state.authorityEpoch}`,
        );
      }

      const dbSnap = await this.#loadDatabaseIamSnapshot({
        applicationId: input.applicationId,
        installationId: input.installationId,
        tenantId: input.tenantId,
        principalId: input.principalId,
      });

      this.#iamAuthority.verifyDatabaseIamSnapshot(state, {
        principalId: input.principalId,
        tenantId: input.tenantId,
        membershipActive: dbSnap.active,
        membershipVersion: dbSnap.membershipVersion,
        roles: dbSnap.roles,
        permissions: dbSnap.permissions,
        ...(dbSnap.authorityEpoch !== undefined
          ? { dbAuthorityEpoch: dbSnap.authorityEpoch }
          : {}),
        ...(input.oidcIssuer !== undefined ? { oidcIssuer: input.oidcIssuer } : {}),
        ...(input.oidcSubject !== undefined ? { oidcSubject: input.oidcSubject } : {}),
      });

      if (input.oidcIssuer !== undefined && input.oidcSubject !== undefined) {
        const oKey = oidcIdentityKey(input.oidcIssuer, input.oidcSubject);
        const oidc = state.oidcIdentities[oKey];
        if (!oidc || oidc.status !== "ACTIVE") {
          throw new ReadyV2AuthorityDeniedError(
            "READY_V2_OIDC_REVOKED",
            "OIDC link is not active",
          );
        }
      }

      const mKey = membershipKey(input.tenantId, input.principalId);
      const extMembership = state.memberships[mKey];
      const effectiveVersion = extMembership?.membershipVersion ?? dbSnap.membershipVersion;
      if (
        input.expectedMembershipVersion !== undefined &&
        effectiveVersion !== input.expectedMembershipVersion
      ) {
        throw new ReadyV2AuthorityDeniedError(
          "READY_V2_MEMBERSHIP_REVOKED",
          `Membership version drifted (${input.expectedMembershipVersion} -> ${effectiveVersion})`,
        );
      }

      return Object.freeze({
        authorityEpoch: state.authorityEpoch,
        membershipVersion: effectiveVersion,
        verifiedAt: this.#now().toISOString(),
      });
    } catch (error) {
      throw mapIamErrorToReadyV2(error);
    }
  }

  async assertAuthorizedBeforeCommit(
    input: CommitBoundaryAuthorityInput,
  ): Promise<void> {
    try {
      const state = await this.#iamAuthority.readState();
      if (this.#recoveryAuthority) {
        const recovery = await this.#recoveryAuthority.recoveryState();
        if (!recovery || recovery.revoked || recovery.state !== "ACTIVE") {
          throw new ReadyV2AuthorityDeniedError(
            "READY_V2_COMMIT_REVALIDATION_FAILED",
            `Commit blocked: recovery authority is ${recovery?.state ?? "MISSING"}`,
          );
        }
        if (Number(recovery.activeEpoch) !== state.authorityEpoch) {
          throw new ReadyV2AuthorityDeniedError(
            "READY_V2_EPOCH_STALE",
            "Commit blocked: recovery epoch mismatch",
          );
        }
      }

      if (
        input.expectedAuthorityEpoch !== undefined &&
        state.authorityEpoch !== input.expectedAuthorityEpoch
      ) {
        throw new ReadyV2AuthorityDeniedError(
          "READY_V2_EPOCH_STALE",
          `Commit blocked: authority epoch advanced (${input.expectedAuthorityEpoch} -> ${state.authorityEpoch})`,
        );
      }

      const dbSnap = await this.#loadDatabaseIamSnapshot({
        applicationId: input.scope.applicationId,
        installationId: state.installationId,
        tenantId: input.scope.tenantId,
        principalId: input.scope.principal.id,
      });

      this.#iamAuthority.verifyDatabaseIamSnapshot(state, {
        principalId: input.scope.principal.id,
        tenantId: input.scope.tenantId,
        membershipActive: dbSnap.active,
        membershipVersion: dbSnap.membershipVersion,
        roles: dbSnap.roles,
        permissions: dbSnap.permissions,
        ...(dbSnap.authorityEpoch !== undefined
          ? { dbAuthorityEpoch: dbSnap.authorityEpoch }
          : {}),
        ...(input.oidcIssuer !== undefined ? { oidcIssuer: input.oidcIssuer } : {}),
        ...(input.oidcSubject !== undefined ? { oidcSubject: input.oidcSubject } : {}),
      });

      const mKey = membershipKey(input.scope.tenantId, input.scope.principal.id);
      const extMembership = state.memberships[mKey];
      const effectiveVersion = extMembership?.membershipVersion ?? dbSnap.membershipVersion;
      if (
        input.expectedMembershipVersion !== undefined &&
        effectiveVersion !== input.expectedMembershipVersion
      ) {
        throw new ReadyV2AuthorityDeniedError(
          "READY_V2_COMMIT_REVALIDATION_FAILED",
          `Commit blocked: membership version changed (${input.expectedMembershipVersion} -> ${effectiveVersion})`,
        );
      }

      const granted = new Set(dbSnap.permissions);
      for (const perm of input.scope.authorization.permissions) {
        if (!granted.has(perm)) {
          throw new ReadyV2AuthorityDeniedError(
            "READY_V2_COMMIT_REVALIDATION_FAILED",
            `Commit blocked: permission '${perm}' was revoked before COMMIT`,
          );
        }
      }
    } catch (error) {
      throw mapIamErrorToReadyV2(error);
    }
  }

  async #loadDatabaseIamSnapshot(input: {
    readonly applicationId: string;
    readonly installationId: string;
    readonly tenantId: string;
    readonly principalId: string;
  }): Promise<{
    readonly active: boolean;
    readonly membershipVersion: number;
    readonly authorityEpoch?: number;
    readonly roles: readonly string[];
    readonly permissions: readonly string[];
  }> {
    const bindingRes = await this.#installationTenantReader.query<{ bound: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM public.platform_installation_tenant_bindings
          WHERE installation_id = $1
            AND application_id = $2
            AND tenant_id = $3
            AND revoked_at IS NULL
       ) AS bound`,
      [input.installationId, input.applicationId, input.tenantId],
    );
    if (bindingRes.rows[0]?.bound !== true) {
      throw new ReadyV2AuthorityDeniedError(
        "READY_V2_INSTALLATION_UNBOUND",
        `Installation ${input.installationId} is not actively bound to tenant ${input.tenantId}`,
      );
    }

    const membershipRes = await this.#membershipReader.query<{
      active: boolean;
      roles: string[];
      permissions: string[];
      membership_version?: string | number;
      authority_epoch?: string | number;
    }>(
      `SELECT active, roles, permissions, membership_version, authority_epoch
         FROM public.platform_memberships
        WHERE application_id = $1
          AND tenant_id = $2
          AND principal_id = $3
        LIMIT 1`,
      [input.applicationId, input.tenantId, input.principalId],
    );
    const row = membershipRes.rows[0];
    if (!row || !row.active) {
      throw new ReadyV2AuthorityDeniedError(
        "READY_V2_MEMBERSHIP_REVOKED",
        `Database membership for ${input.principalId} in ${input.tenantId} is inactive or missing`,
      );
    }
    const version =
      row.membership_version !== undefined ? Number(row.membership_version) : 1;
    const epoch =
      row.authority_epoch !== undefined ? Number(row.authority_epoch) : undefined;
    return {
      active: row.active,
      membershipVersion: Number.isFinite(version) && version >= 1 ? version : 1,
      ...(epoch !== undefined && Number.isFinite(epoch) ? { authorityEpoch: epoch } : {}),
      roles: row.roles,
      permissions: row.permissions,
    };
  }
}
