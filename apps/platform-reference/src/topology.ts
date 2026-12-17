/**
 * Deployment topology gate for the Wave 1 release posture (F-012).
 *
 * CMS publication isolation is still enforced in application code: no CMS table
 * has row-level security. Until F-012 option A (CMS RLS) is accepted and
 * implemented, only a single-installation deployment without external tenant
 * onboarding is supported. This guard fails closed at boot instead of letting a
 * configuration enable a topology whose isolation has not been proven.
 */
export type SupportedTopology = "single-installation";

export class UnsupportedTopologyError extends Error {
  readonly code = "unsupported_topology";

  constructor(message: string) {
    super(message);
    this.name = "UnsupportedTopologyError";
  }
}

function enabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function assertSupportedTopology(
  env: Record<string, string | undefined>,
): SupportedTopology {
  const topology = (
    env.PLATFORM_TOPOLOGY?.trim() || "single-installation"
  ).toLowerCase();
  if (topology !== "single-installation") {
    throw new UnsupportedTopologyError(
      `PLATFORM_TOPOLOGY '${topology}' is not supported: CMS publication isolation is application-level and F-012 option A (CMS row-level security) has not been accepted or implemented`,
    );
  }
  if (enabled(env.PLATFORM_EXTERNAL_TENANT_ONBOARDING)) {
    throw new UnsupportedTopologyError(
      "PLATFORM_EXTERNAL_TENANT_ONBOARDING is not supported: external tenant onboarding requires F-012 option A (CMS row-level security) first",
    );
  }
  return topology;
}

export class UnsupportedAuthenticationModeError extends Error {
  readonly code = "unsupported_authentication_mode";

  constructor(message: string) {
    super(message);
    this.name = "UnsupportedAuthenticationModeError";
  }
}

const PRODUCTION_ENVIRONMENTS = new Set(["production", "prod"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function assertValidProductionOidcEnv(env: Record<string, string | undefined>): void {
  if (env.PLATFORM_OIDC_PRODUCTION_APPROVED?.trim() !== "true") {
    throw new UnsupportedAuthenticationModeError(
      "Platform authentication is not activated in production; owner and production IdP gates remain required",
    );
  }
  if (env.PLATFORM_OIDC_ALLOW_INSECURE_LOOPBACK?.trim() === "true") {
    throw new UnsupportedAuthenticationModeError(
      "Insecure loopback OIDC HTTP is prohibited in production",
    );
  }
  const issuer = env.PLATFORM_OIDC_ISSUER?.trim() ?? "";
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(issuer);
  } catch {
    throw new UnsupportedAuthenticationModeError(
      "PLATFORM_OIDC_ISSUER must be a valid HTTPS URL in production",
    );
  }
  if (
    issuerUrl.protocol !== "https:" ||
    LOOPBACK_HOSTS.has(issuerUrl.hostname) ||
    issuerUrl.username ||
    issuerUrl.password ||
    issuerUrl.search ||
    issuerUrl.hash
  ) {
    throw new UnsupportedAuthenticationModeError(
      "PLATFORM_OIDC_ISSUER must be a non-loopback HTTPS URL in production",
    );
  }
  if (
    !env.PLATFORM_OIDC_AUDIENCE?.trim() ||
    !env.PLATFORM_OIDC_CLIENT_ID?.trim() ||
    !env.PLATFORM_OIDC_CLIENT_SECRET?.trim()
  ) {
    throw new UnsupportedAuthenticationModeError(
      "PLATFORM_OIDC_AUDIENCE, PLATFORM_OIDC_CLIENT_ID, and PLATFORM_OIDC_CLIENT_SECRET are required in production",
    );
  }
}

/** Production OIDC requires explicit approved IdP configuration; static reference mode is always prohibited in production. */
export function assertPlatformAuthenticationMode(
  env: Record<string, string | undefined>,
): "reference" | "oidc" {
  const mode = (env.PLATFORM_AUTH_MODE?.trim() || "reference").toLowerCase();
  if (mode !== "reference" && mode !== "oidc") {
    throw new UnsupportedAuthenticationModeError(`PLATFORM_AUTH_MODE '${mode}' is unsupported`);
  }
  const environment = env.PLATFORM_ENVIRONMENT?.trim().toLowerCase() ?? "";
  const isProduction =
    env.NODE_ENV?.trim().toLowerCase() === "production" ||
    PRODUCTION_ENVIRONMENTS.has(environment);
  if (isProduction) {
    if (mode !== "oidc") {
      throw new UnsupportedAuthenticationModeError(
        "Static reference authentication is prohibited in production; approved OIDC is required",
      );
    }
    assertValidProductionOidcEnv(env);
  }
  return mode;
}

export function assertReferenceAuthenticationMode(
  env: Record<string, string | undefined>,
): "reference" {
  if (assertPlatformAuthenticationMode(env) !== "reference") {
    throw new UnsupportedAuthenticationModeError("PLATFORM_AUTH_MODE=oidc requires the configured OIDC adapter");
  }
  return "reference";
}
