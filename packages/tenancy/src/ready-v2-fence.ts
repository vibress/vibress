import type {
  ApplicationId,
  InstallationId,
  PrincipalId,
  TenantId,
} from "@vibress/platform-kernel";
import type { VerifiedScope } from "./scope";

export interface QueryableLike {
  query<TRow = unknown>(
    sql: string,
    parameters?: readonly unknown[],
  ): Promise<{ readonly rows: TRow[]; readonly rowCount: number | null; readonly command?: string }>;
}

export type ReadyV2DenialCode =
  | "READY_V2_AUTHORITY_UNAVAILABLE"
  | "READY_V2_INSTALLATION_UNBOUND"
  | "READY_V2_EPOCH_STALE"
  | "READY_V2_MEMBERSHIP_REVOKED"
  | "READY_V2_OIDC_REVOKED"
  | "READY_V2_COMMIT_REVALIDATION_FAILED";

export class ReadyV2AuthorityDeniedError extends Error {
  readonly code: ReadyV2DenialCode;

  constructor(code: ReadyV2DenialCode, message: string) {
    super(message);
    this.name = "ReadyV2AuthorityDeniedError";
    this.code = code;
  }
}

export interface ReadyV2AuthorityFenceInput {
  readonly principalId: PrincipalId;
  readonly applicationId: ApplicationId;
  readonly installationId: InstallationId;
  readonly tenantId: TenantId;
  readonly expectedAuthorityEpoch?: number;
  readonly expectedMembershipVersion?: number;
  readonly oidcIssuer?: string;
  readonly oidcSubject?: string;
}

export interface ReadyV2AuthorityFenceResult {
  readonly authorityEpoch: number;
  readonly membershipVersion: number;
  readonly verifiedAt: string;
}

export interface ReadyV2AuthorityFence {
  assertReadyV2(
    input: ReadyV2AuthorityFenceInput,
  ): Promise<ReadyV2AuthorityFenceResult>;
}

export interface CommitBoundaryAuthorityInput {
  readonly scope: VerifiedScope;
  readonly client: QueryableLike;
  readonly expectedAuthorityEpoch?: number;
  readonly expectedMembershipVersion?: number;
  readonly oidcIssuer?: string;
  readonly oidcSubject?: string;
}

export interface CommitBoundaryAuthorityValidator {
  assertAuthorizedBeforeCommit(input: CommitBoundaryAuthorityInput): Promise<void>;
}
