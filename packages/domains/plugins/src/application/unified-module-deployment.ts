import {
  getDbPool,
  verifyRuntimeDeploymentIdentity,
  type RegistryQueryable,
} from "@vibress/database";
import {
  defineApplication,
  PLATFORM_KERNEL_VERSION,
  asInstallationId,
} from "@vibress/platform-kernel";
import type { UnifiedModuleDeploymentConfig } from "../infrastructure/unified-module-release-repository";
import { TrustedExternalPluginHost } from "./trusted-external-plugin-host";

/** Stable host identity used by the normal API and Worker composition roots. */
export const VIBRESS_CORE_APPLICATION = defineApplication({
  id: "vibress-core",
  name: "Vibress Core",
  version: PLATFORM_KERNEL_VERSION,
});

/**
 * Resolve the operator-provisioned identity only when a signed v2 lockfile is
 * present. Legacy lockfiles and bundled plugins retain their existing path.
 * The artifact digest is compared with the deployment registry; this does not
 * provide independent artifact provenance or authorize production activation.
 */
export async function resolveUnifiedModuleDeployment(
  runtimeClient: RegistryQueryable = getDbPool(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<UnifiedModuleDeploymentConfig | undefined> {
  const verifierConnectionString = env.PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL;
  delete env.PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL;
  if (!(await new TrustedExternalPluginHost().hasUnifiedModules())) return undefined;

  const installationId = required(env.VIBRESS_INSTALLATION_ID, "VIBRESS_INSTALLATION_ID");
  const environment = required(env.PLATFORM_ENVIRONMENT, "PLATFORM_ENVIRONMENT");
  const artifactDigest = required(env.PLATFORM_ARTIFACT_DIGEST, "PLATFORM_ARTIFACT_DIGEST");
  const verifierUrl = required(verifierConnectionString, "PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL");
  const verified = await verifyRuntimeDeploymentIdentity({
    runtimeClient,
    verifierConnectionString: verifierUrl,
    application: VIBRESS_CORE_APPLICATION,
    installationId: asInstallationId(installationId),
    environment,
    artifactDigest,
  });

  const verifiedArtifactDigest = verified.installation.artifactDigest;
  if (!verifiedArtifactDigest) {
    throw new Error("Deployment registry has no artifact digest for this installation");
  }
  return {
    application: VIBRESS_CORE_APPLICATION,
    installationId: verified.installation.id,
    environment: verified.installation.environment,
    artifactDigest: verifiedArtifactDigest,
  };
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`${name} is required for Unified Manifest v2`);
  return value.trim();
}
