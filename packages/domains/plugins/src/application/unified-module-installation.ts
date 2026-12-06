import {
  verifyDeploymentIdentity,
  type VerifyDeploymentIdentityOptions,
} from "@vibress/database";
import type { ApplicationId } from "@vibress/platform-kernel";

export interface UnifiedModuleInstallationOwner {
  readonly installationId: string;
  readonly applicationId: ApplicationId;
  readonly environment: string;
  readonly artifactDigest: string;
  readonly applicationManifestDigest: string;
}

/**
 * Resolves the owner from the provisioned installation and deployed application
 * identity. The runtime database must be isolated to exactly one installation;
 * a caller/environment claim or lone registry row is never sufficient.
 */
export async function verifyUnifiedModuleInstallationOwner(
  options: VerifyDeploymentIdentityOptions,
): Promise<UnifiedModuleInstallationOwner> {
  const deployment = await verifyDeploymentIdentity(options);
  const count = await options.client.query<{ count: string | number }>(
    "SELECT count(*)::int AS count FROM public.platform_installations",
  );
  if (Number(count.rows[0]?.count) !== 1) {
    throw new Error("UNIFIED_MODULE_INSTALLATION_OWNERSHIP_AMBIGUOUS");
  }
  const artifactDigest = deployment.installation.artifactDigest;
  if (!artifactDigest)
    throw new Error("UNIFIED_MODULE_INSTALLATION_ARTIFACT_UNPINNED");
  return Object.freeze({
    installationId: deployment.installation.id,
    applicationId: deployment.registration.applicationId,
    environment: deployment.installation.environment,
    artifactDigest,
    applicationManifestDigest: deployment.registration.manifestDigest,
  });
}
