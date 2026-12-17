import {
  NonRewindableIamAuthority,
  SecurityProductionOidcAuthenticationAdapter,
  type ApprovedJwksSource,
  type OidcJwks,
  type RevocationAuthority,
} from "@vibress/database";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  type ApplicationId,
  type InstallationId,
  type PrincipalId,
  type TenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import type { ScopeResolver } from "@vibress/tenancy";

export {
  IdentityDeniedError,
  type ApprovedJwksSource,
  type IdentityDenialCode,
  type RevocationAuthority,
} from "@vibress/database";

export interface OidcPrincipalResolver {
  resolve(issuer: string, subject: string): Promise<PrincipalId | null>;
}

export interface InstallationTenantAuthority {
  isTenantBound(
    installationId: InstallationId,
    applicationId: ApplicationId,
    tenantId: TenantId,
  ): Promise<boolean>;
}

export interface ProductionOidcConfig {
  issuer: string;
  audience: string;
  clientId: string;
  applicationId: ApplicationId | string;
  installationId: InstallationId | string;
  jwksSource: ApprovedJwksSource;
  revocation: RevocationAuthority;
  principalResolver: OidcPrincipalResolver;
  installationTenancy: InstallationTenantAuthority;
  membership: ScopeResolver;
  nonRewindableIamAuthority?: NonRewindableIamAuthority;
  expectedAuthorityEpoch?: number;
  now?: () => number;
  jwksTtlSeconds?: number;
  maxTokenLifetimeSeconds?: number;
  clockSkewSeconds?: number;
  /** Explicit loopback HTTP exception only for disposable provider tests. */
  allowInsecureLoopbackForTests?: boolean;
}

export class ProductionOidcAuthenticationAdapter {
  readonly #inner: SecurityProductionOidcAuthenticationAdapter;

  constructor(config: ProductionOidcConfig) {
    const applicationId = asApplicationId(config.applicationId);
    const installationId = asInstallationId(config.installationId);
    this.#inner = new SecurityProductionOidcAuthenticationAdapter({
      ...config,
      applicationId,
      installationId,
      installationTenancy: {
        isTenantBound: (installId, appId, tenantId) =>
          config.installationTenancy.isTenantBound(
            asInstallationId(installId),
            asApplicationId(appId),
            asTenantId(tenantId),
          ),
      },
      membership: {
        resolve: (principalId, appId, tenantId) =>
          config.membership.resolve(
            asPrincipalId(principalId),
            asApplicationId(appId),
            asTenantId(tenantId),
          ),
      },
    });
  }

  async authenticate(input: {
    token: string;
    tenantId: TenantId | string;
    applicationId: ApplicationId | string;
    installationId: InstallationId | string;
  }): Promise<VerifiedPrincipal> {
    const verified = await this.#inner.authenticate(input);
    return Object.freeze({
      id: asPrincipalId(verified.id),
      kind: verified.kind,
      applicationId: asApplicationId(verified.applicationId),
      tenantIds: Object.freeze(verified.tenantIds.map((t) => asTenantId(t))),
      roles: Object.freeze([...verified.roles]),
      permissions: Object.freeze([...verified.permissions]),
    });
  }
}

export type { OidcJwks };
