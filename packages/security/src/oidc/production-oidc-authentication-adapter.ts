import { createHash } from "node:crypto";
import {
  NonRewindableIamAuthority,
  NonRewindableIamError,
} from "../non-rewindable-iam-authority";
import {
  InvalidOidcTokenError,
  OidcPrincipalVerifier,
  type OidcJwks,
  type OidcPrincipalVerifierConfig,
  type OidcVerifiedPrincipal,
} from "./oidc-principal-verifier";

/**
 * W1-T07 provider-independent identity adapter with optional non-rewindable
 * external IAM verification. Production startup validates explicit issuer,
 * client, audience, and revocation configuration (fail-closed if absent).
 */
export interface ApprovedJwksSource { load(): Promise<OidcJwks> }
export interface RevocationAuthority {
  /** Authoritative per-attempt decision. Throw on outage; never log the raw token. */
  isActive(input: { token: string; tokenDigest: string; issuer: string; subject: string }): Promise<boolean>;
}
export interface OidcPrincipalResolver {
  resolve(issuer: string, subject: string): Promise<string | null>;
}
export interface InstallationTenantAuthority {
  isTenantBound(installationId: string, applicationId: string, tenantId: string): Promise<boolean>;
}
export interface OidcMembershipSnapshot {
  readonly principalId: string;
  readonly applicationId: string;
  readonly tenantId: string;
  readonly active: boolean;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly membershipVersion?: number;
}
export interface OidcScopeResolver {
  resolve(principalId: string, applicationId: string, tenantId: string): Promise<OidcMembershipSnapshot | null>;
}
export type IdentityDenialCode =
  | "invalid_token_profile" | "wrong_client" | "token_lifetime_exceeded"
  | "wrong_context" | "unlinked_identity" | "identity_unavailable" | "revoked_token" | "revocation_unavailable"
  | "installation_tenant_denied" | "scope_unavailable" | "tenant_denied" | "membership_unavailable" | "jwks_unavailable";
export class IdentityDeniedError extends Error {
  constructor(readonly code: IdentityDenialCode) {
    super("Identity denied: " + code);
    this.name = "IdentityDeniedError";
  }
}
export interface ProductionOidcConfig {
  issuer: string;
  audience: string;
  clientId: string;
  applicationId: string;
  installationId: string;
  jwksSource: ApprovedJwksSource;
  revocation: RevocationAuthority;
  principalResolver: OidcPrincipalResolver;
  installationTenancy: InstallationTenantAuthority;
  membership: OidcScopeResolver;
  nonRewindableIamAuthority?: NonRewindableIamAuthority;
  expectedAuthorityEpoch?: number;
  now?: () => number;
  jwksTtlSeconds?: number;
  maxTokenLifetimeSeconds?: number;
  clockSkewSeconds?: number;
  /** Explicit loopback HTTP exception only for disposable provider tests. */
  allowInsecureLoopbackForTests?: boolean;
}

function integerLimit(value: number | undefined, fallback: number, min: number, max: number) {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new Error("Invalid bounded identity configuration");
  }
  return resolved;
}
function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
/** Untrusted parsing is solely for rejection; never authorize without signature verification. */
function envelope(token: string) {
  if (typeof token !== "string" || token.length === 0 || token.length > 16384) {
    throw new IdentityDeniedError("invalid_token_profile");
  }
  const parts = token.split(".");
  if (parts.length !== 3) throw new IdentityDeniedError("invalid_token_profile");
  try {
    const decode = (part: string) => {
      if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error("invalid-base64url");
      return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    };
    const header = decode(parts[0] ?? "");
    const claims = decode(parts[1] ?? "");
    if (!isRecord(header) || !isRecord(claims)) throw new Error("invalid-json");
    return { header, claims };
  } catch {
    throw new IdentityDeniedError("invalid_token_profile");
  }
}

interface JwksCache { verifier: OidcPrincipalVerifier; expiresAt: number }
/**
 * Enforces RFC 9068 access-token typing + exact client binding.
 * Strictly NO ID-token-as-API-bearer exchange.
 * Server-side membership is checked before hydrating tenantIds; RouteExecutor
 * must independently recheck membership, permissions and policy per action.
 */
export class ProductionOidcAuthenticationAdapter {
  readonly #application: string;
  readonly #installation: string;
  readonly #config: ProductionOidcConfig;
  readonly #now: () => number;
  readonly #ttl: number;
  readonly #maxLifetime: number;
  readonly #skew: number;
  #cache: JwksCache | null = null;
  #pending: Promise<JwksCache> | null = null;
  #lastRefresh = Number.NEGATIVE_INFINITY;

  constructor(config: ProductionOidcConfig) {
    let issuerUrl: URL;
    try { issuerUrl = new URL(config.issuer); } catch { throw new Error("OIDC issuer URL is invalid"); }
    const insecureLoopback = config.allowInsecureLoopbackForTests === true &&
      process.env.VIBRESS_DISPOSABLE_ONLY === "true" && process.env.NODE_ENV !== "production" &&
      issuerUrl.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(issuerUrl.hostname);
    if ((!/^https:\/\/[^\s/?#]+/.test(config.issuer) && !insecureLoopback) ||
        config.issuer.includes("?") || config.issuer.includes("#") ||
        !config.audience?.trim() || !config.clientId?.trim()) {
      throw new Error("OIDC issuer must be HTTPS (except explicitly disposable loopback tests) with audience and client ID");
    }
    if (!config.applicationId?.trim() || !config.installationId?.trim()) {
      throw new Error("applicationId and installationId are required");
    }
    this.#application = config.applicationId.trim();
    this.#installation = config.installationId.trim();
    this.#config = config;
    this.#now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.#ttl = integerLimit(config.jwksTtlSeconds, 300, 1, 3600);
    this.#maxLifetime = integerLimit(config.maxTokenLifetimeSeconds, 900, 60, 3600);
    this.#skew = integerLimit(config.clockSkewSeconds, 30, 0, 120);
  }

  async authenticate(input: {
    token: string;
    tenantId: string;
    applicationId: string;
    installationId: string;
  }): Promise<OidcVerifiedPrincipal> {
    if (input.applicationId.trim() !== this.#application ||
        input.installationId.trim() !== this.#installation) {
      throw new IdentityDeniedError("wrong_context");
    }
    const tenant = input.tenantId.trim();
    if (!tenant) {
      throw new IdentityDeniedError("wrong_context");
    }
    const { header, claims } = envelope(input.token);
    // Never follow untrusted JOSE key addresses or critical extensions.
    if ((header.typ !== "at+jwt" && header.typ !== "application/at+jwt" &&
        !(header.typ === "JWT" && claims.typ === "Bearer")) ||
        "jku" in header || "x5u" in header || "jwk" in header ||
        "crit" in header || "b64" in header || "cty" in header) {
      throw new IdentityDeniedError("invalid_token_profile");
    }
    const verified = await this.#verify(input.token);
    if (typeof claims.sub !== "string" || claims.sub.length === 0) throw new IdentityDeniedError("invalid_token_profile");
    let linkedPrincipalId: string | null;
    try { linkedPrincipalId = await this.#config.principalResolver.resolve(this.#config.issuer, claims.sub); }
    catch { throw new IdentityDeniedError("identity_unavailable"); }
    if (!linkedPrincipalId) throw new IdentityDeniedError("unlinked_identity");
    const principal = Object.freeze({ ...verified, id: linkedPrincipalId });
    // Claims are checked only after signature, issuer and application/install verification.
    const tokenClient = claims.client_id ?? claims.azp;
    if (tokenClient !== this.#config.clientId ||
        ("client_id" in claims && claims.client_id !== this.#config.clientId) ||
        ("azp" in claims && claims.azp !== this.#config.clientId)) {
      throw new IdentityDeniedError("wrong_client");
    }
    if (claims.aud !== this.#config.audience &&
        !(Array.isArray(claims.aud) && claims.aud.length === 1 &&
          claims.aud[0] === this.#config.audience)) {
      throw new IdentityDeniedError("invalid_token_profile");
    }
    // RFC 9068 requires a bounded jti. This does not itself prevent replay.
    if (typeof claims.jti !== "string" || claims.jti.trim() === "" ||
        claims.jti.length > 256 || [...claims.jti].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) {
      throw new IdentityDeniedError("invalid_token_profile");
    }
    if (typeof claims.exp !== "number" || typeof claims.iat !== "number" ||
        claims.exp <= claims.iat ||
        claims.exp - claims.iat > this.#maxLifetime) {
      throw new IdentityDeniedError("token_lifetime_exceeded");
    }
    if (principal.kind !== "end_user" || principal.applicationId !== this.#application ||
        principal.tenantIds.length !== 0 || principal.roles.length !== 0 ||
        principal.permissions.length !== 0) {
      throw new IdentityDeniedError("wrong_context");
    }
    let active: boolean;
    try {
      active = await this.#config.revocation.isActive({
        token: input.token,
        tokenDigest: createHash("sha256").update(input.token).digest("hex"),
        issuer: this.#config.issuer,
        subject: claims.sub,
      });
    } catch {
      throw new IdentityDeniedError("revocation_unavailable");
    }
    if (active !== true) throw new IdentityDeniedError("revoked_token");

    let bound: boolean;
    try { bound = await this.#config.installationTenancy.isTenantBound(this.#installation, this.#application, tenant); }
    catch { throw new IdentityDeniedError("scope_unavailable"); }
    if (!bound) throw new IdentityDeniedError("installation_tenant_denied");

    let membership: OidcMembershipSnapshot | null;
    try {
      membership = await this.#config.membership.resolve(principal.id, this.#application, tenant);
    } catch {
      throw new IdentityDeniedError("membership_unavailable");
    }
    if (!membership || !membership.active || membership.principalId !== principal.id ||
        membership.applicationId !== this.#application || membership.tenantId !== tenant) {
      throw new IdentityDeniedError("tenant_denied");
    }
    if (this.#config.nonRewindableIamAuthority) {
      try {
        await this.#config.nonRewindableIamAuthority.assertDatabaseSnapshotCurrent({
          principalId: principal.id,
          tenantId: tenant,
          membershipActive: membership.active,
          membershipVersion: membership.membershipVersion ?? 1,
          roles: membership.roles,
          permissions: membership.permissions,
          oidcIssuer: this.#config.issuer,
          oidcSubject: claims.sub,
          ...(this.#config.expectedAuthorityEpoch !== undefined
            ? { dbAuthorityEpoch: this.#config.expectedAuthorityEpoch }
            : {}),
        });
      } catch (error) {
        if (error instanceof NonRewindableIamError) {
          if (error.code === "OIDC_IDENTITY_REVOKED" || error.code === "OIDC_IDENTITY_NOT_FOUND" || error.code === "OIDC_IDENTITY_MISMATCH") {
            throw new IdentityDeniedError("revoked_token");
          }
          if (error.code === "INSTALLATION_TENANT_REVOKED" || error.code === "INSTALLATION_TENANT_UNBOUND") {
            throw new IdentityDeniedError("installation_tenant_denied");
          }
          if (error.code === "IAM_AUTHORITY_UNAVAILABLE" || error.code === "IAM_AUTHORITY_CORRUPT") {
            throw new IdentityDeniedError("membership_unavailable");
          }
          throw new IdentityDeniedError("tenant_denied");
        }
        throw new IdentityDeniedError("membership_unavailable");
      }
    }
    // Both the tenant and grants come from the trusted membership directory.
    // JWT roles/permissions are NEVER copied. RouteExecutor re-resolves
    // membership and intersects these grants with the latest snapshot before
    // PolicyEngine allows the action; a revoked permission therefore fails.
    return Object.freeze({
      ...principal, tenantIds: Object.freeze([tenant]),
      roles: Object.freeze([]),
      permissions: Object.freeze([...membership.permissions]),
    });
  }

  async #verify(token: string): Promise<OidcVerifiedPrincipal> {
    const cache = await this.#cached();
    try { return cache.verifier.verify(token); }
    catch (error) {
      if (!(error instanceof InvalidOidcTokenError) || error.code !== "unknown_key" ||
          this.#now() - this.#lastRefresh < 30) throw error;
      return (await this.#reload()).verifier.verify(token);
    }
  }

  async #cached(): Promise<JwksCache> {
    if (this.#cache && this.#now() < this.#cache.expiresAt) return this.#cache;
    return this.#reload();
  }
  async #reload(): Promise<JwksCache> {
    if (this.#pending) return this.#pending;
    this.#lastRefresh = this.#now();
    this.#pending = (async () => {
      try {
        const jwks = await this.#config.jwksSource.load();
        if (!jwks || !Array.isArray(jwks.keys) ||
            jwks.keys.length === 0 || jwks.keys.length > 32) throw new Error("jwks-size");
        const verifierConfig: OidcPrincipalVerifierConfig = {
          issuer: this.#config.issuer, audience: this.#config.audience,
          applicationId: this.#application, installationId: this.#installation,
          principalKind: "end_user", algorithms: ["RS256", "ES256"],
          clockSkewSeconds: this.#skew, now: this.#now,
        };
        const cache = {
          verifier: new OidcPrincipalVerifier(verifierConfig, jwks),
          expiresAt: this.#now() + this.#ttl,
        };
        this.#cache = cache;
        return cache;
      } catch {
        throw new IdentityDeniedError("jwks_unavailable");
      }
    })();
    try { return await this.#pending; }
    finally { this.#pending = null; }
  }
}
