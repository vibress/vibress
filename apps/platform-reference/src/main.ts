import { Pool } from "pg";
import { PolicyEngine } from "@vibress/tenancy";
import { asInstallationId } from "@vibress/platform-kernel";
import {
  assertSafePlatformOidcIdentityReaderRole,
  PlatformInstallationTenantResolver,
  PlatformMembershipResolver,
  PlatformOidcPrincipalResolver,
  REFERENCE_CRM_RUNTIME_PRIVILEGE_CONTRACT,
} from "@vibress/database";
import {
  createReferenceApplication,
  REFERENCE_PERMISSIONS,
} from "./application";
import { startReferenceApplication } from "./start";
import { ReferenceTokenDirectory } from "./token-directory";
import { ProductionOidcAuthenticationAdapter } from "./production-oidc-authentication-adapter";
import { OidcProviderClient } from "./oidc-provider-client";
import { assertPlatformAuthenticationMode, assertSupportedTopology } from "./topology";

const HOST = process.env.PLATFORM_REFERENCE_HOST ?? "127.0.0.1";
const PORT = Number(process.env.PLATFORM_REFERENCE_PORT ?? "4100");
const POLICY_VERSION = "reference-crm-1.0.0";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function main(): Promise<void> {
  assertSupportedTopology(process.env);
  const authMode = assertPlatformAuthenticationMode(process.env);

  if (process.env.DATABASE_URL?.trim()) {
    throw new Error(
      "The request-serving process must not receive DATABASE_URL; run the provisioning executable separately",
    );
  }

  const runtimeUrl = required("PLATFORM_RUNTIME_DATABASE_URL");
  const readerUrl = required("PLATFORM_MEMBERSHIP_READER_DATABASE_URL");
  const verifierUrl = required("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL");
  const identityUrl = authMode === "oidc" ? required("PLATFORM_OIDC_IDENTITY_READER_DATABASE_URL") : undefined;
  const databaseUrls = [runtimeUrl, readerUrl, verifierUrl, ...(identityUrl ? [identityUrl] : [])];
  if (new Set(databaseUrls).size !== databaseUrls.length) {
    throw new Error("Platform runtime, membership, deployment-verifier and OIDC identity-reader database URLs must be distinct");
  }

  const application = createReferenceApplication();
  const installationId = asInstallationId(
    process.env.PLATFORM_INSTALLATION_ID ?? "reference-installation",
  );
  const environment = required("PLATFORM_ENVIRONMENT");
  const artifactDigest = required("PLATFORM_ARTIFACT_DIGEST");
  const tokens = authMode === "reference" ? ReferenceTokenDirectory.fromJson(
    application.id,
    process.env.PLATFORM_REFERENCE_TOKENS,
  ) : undefined;
  const oidcProvider = authMode === "oidc" ? new OidcProviderClient({
    issuer: required("PLATFORM_OIDC_ISSUER"),
    clientId: required("PLATFORM_OIDC_CLIENT_ID"),
    clientSecret: required("PLATFORM_OIDC_CLIENT_SECRET"),
    ...(process.env.PLATFORM_OIDC_ALLOWED_ENDPOINT_ORIGINS ? {
      allowedEndpointOrigins: process.env.PLATFORM_OIDC_ALLOWED_ENDPOINT_ORIGINS.split(",").map(origin => origin.trim()).filter(Boolean),
    } : {}),
    allowInsecureLoopbackForTests: process.env.PLATFORM_OIDC_ALLOW_INSECURE_LOOPBACK === "true",
  }) : undefined;

  const readerPool = new Pool({ connectionString: readerUrl, max: 4 });
  const identityPool = identityUrl ? new Pool({ connectionString: identityUrl, max: 2 }) : undefined;
  const oidc = oidcProvider && identityPool ? new ProductionOidcAuthenticationAdapter({
    issuer: required("PLATFORM_OIDC_ISSUER"),
    audience: required("PLATFORM_OIDC_AUDIENCE"),
    clientId: required("PLATFORM_OIDC_CLIENT_ID"),
    applicationId: application.id,
    installationId,
    jwksSource: oidcProvider,
    revocation: oidcProvider,
    principalResolver: new PlatformOidcPrincipalResolver(identityPool),
    installationTenancy: new PlatformInstallationTenantResolver(identityPool),
    membership: new PlatformMembershipResolver(readerPool),
    allowInsecureLoopbackForTests: process.env.VIBRESS_DISPOSABLE_ONLY === "true",
  }) : undefined;
  delete process.env.PLATFORM_OIDC_CLIENT_SECRET;
  const runtimePool = new Pool({ connectionString: runtimeUrl, max: 8 });
  const verifierPool = new Pool({ connectionString: verifierUrl, max: 1 });
  // The pools own their credentials; do not leave connection strings in the
  // environment for request handlers or diagnostics to read.
  delete process.env.PLATFORM_RUNTIME_DATABASE_URL;
  delete process.env.PLATFORM_MEMBERSHIP_READER_DATABASE_URL;
  delete process.env.PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL;
  delete process.env.PLATFORM_OIDC_IDENTITY_READER_DATABASE_URL;

  try {
    if (identityPool) await assertSafePlatformOidcIdentityReaderRole(identityPool);
    const { app, deployment } = await startReferenceApplication({
      application,
      installationId,
      ...(tokens ? { tokens } : {}),
      ...(oidc ? { oidc } : {}),
      verifierPool,
      readerPool,
      runtimePool,
      environment,
      artifactDigest,
      runtimePrivilegeContract: REFERENCE_CRM_RUNTIME_PRIVILEGE_CONTRACT,
      host: HOST,
      port: PORT,
      policyVersion: POLICY_VERSION,
      policy: new PolicyEngine([
        {
          id: "reference-crm-read",
          action: REFERENCE_PERMISSIONS.readCustomers,
          effect: "allow",
        },
        {
          id: "reference-crm-create",
          action: REFERENCE_PERMISSIONS.createCustomer,
          effect: "allow",
        },
        {
          id: "reference-crm-update",
          action: REFERENCE_PERMISSIONS.updateCustomer,
          effect: "allow",
        },
        {
          id: "reference-crm-delete",
          action: REFERENCE_PERMISSIONS.deleteCustomer,
          effect: "allow",
        },
        {
          id: "reference-crm-archive",
          action: REFERENCE_PERMISSIONS.archiveCustomer,
          effect: "allow",
        },
      ]),
      onUnexpectedError: (error) => {
        console.error("[platform-reference] action failed", error);
      },
    });

    console.log(
      `[platform-reference] ${application.id} listening on http://${HOST}:${PORT} (installation: ${deployment.installation.id}, environment: ${deployment.installation.environment})`,
    );

    const shutdown = async (signal: string): Promise<void> => {
      console.log(`[platform-reference] ${signal} received, shutting down`);
      await app.close();
      await readerPool.end();
      await identityPool?.end();
      await runtimePool.end();
      process.exit(0);
    };
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
  } catch (error) {
    await readerPool.end().catch(() => undefined);
    await identityPool?.end().catch(() => undefined);
    await runtimePool.end().catch(() => undefined);
    await verifierPool.end().catch(() => undefined);
    throw error;
  }
}

main().catch((error) => {
  console.error("[platform-reference] failed to start", error);
  process.exit(1);
});
