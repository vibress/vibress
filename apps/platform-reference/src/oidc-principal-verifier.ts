import {
  SecurityOidcPrincipalVerifier,
  type OidcJwks,
  type OidcPrincipalVerifierConfig as SecurityOidcPrincipalVerifierConfig,
} from "@vibress/database";
import {
  asApplicationId,
  asPrincipalId,
  type ApplicationId,
  type PrincipalKind,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";

export {
  DEFAULT_OIDC_ALGORITHMS,
  InvalidOidcJwkSetError,
  InvalidOidcTokenError,
  OIDC_APPLICATION_CLAIM,
  OIDC_INSTALLATION_CLAIM,
  deriveOidcPrincipalId,
  type OidcAlgorithm,
  type OidcJwk,
  type OidcJwks,
  type OidcTokenViolationCode,
} from "@vibress/database";

export interface OidcPrincipalVerifierConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly applicationId: ApplicationId | string;
  readonly installationId: string;
  /** Resolved server-side; a token cannot choose its own principal kind. */
  readonly principalKind?: PrincipalKind;
  readonly algorithms?: readonly ("RS256" | "ES256")[];
  readonly clockSkewSeconds?: number;
  /** Seconds since the epoch. Injectable for deterministic tests. */
  readonly now?: () => number;
}

export class OidcPrincipalVerifier {
  readonly #inner: SecurityOidcPrincipalVerifier;
  readonly #applicationId: ApplicationId;

  constructor(config: OidcPrincipalVerifierConfig, jwks: OidcJwks) {
    this.#applicationId = asApplicationId(config.applicationId);
    const securityConfig: SecurityOidcPrincipalVerifierConfig = {
      ...config,
      applicationId: this.#applicationId,
    };
    this.#inner = new SecurityOidcPrincipalVerifier(securityConfig, jwks);
  }

  verify(token: string): VerifiedPrincipal {
    const verified = this.#inner.verify(token);
    return Object.freeze({
      id: asPrincipalId(verified.id),
      kind: verified.kind,
      applicationId: this.#applicationId,
      tenantIds: Object.freeze([]),
      roles: Object.freeze([]),
      permissions: Object.freeze([]),
    });
  }
}
