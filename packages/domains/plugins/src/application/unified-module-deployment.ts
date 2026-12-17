import { readFileSync } from "node:fs";
import {
  getDbPool,
  verifyRuntimeDeploymentIdentity,
  type RegistryQueryable,
  type VerifyArtifactProvenanceInput,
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

function resolveArtifactProvenance(
  env: NodeJS.ProcessEnv,
): { readonly artifactProvenance?: VerifyArtifactProvenanceInput; readonly requireArtifactProvenance: boolean } {
  const provenanceFile = env.PLATFORM_ARTIFACT_PROVENANCE_FILE?.trim();
  const signatureFile = env.PLATFORM_ARTIFACT_PROVENANCE_SIGNATURE_FILE?.trim();
  const publicKeyFile = env.PLATFORM_ARTIFACT_PROVENANCE_PUBLIC_KEY_FILE?.trim();
  const expectedSignerSha256 = env.PLATFORM_EXPECTED_ARTIFACT_PROVENANCE_SIGNER_SHA256?.trim();
  const hasAny = Boolean(provenanceFile || signatureFile || publicKeyFile || expectedSignerSha256);
  const requireArtifactProvenance = env.NODE_ENV === "production" || hasAny;
  if (!requireArtifactProvenance) {
    return { requireArtifactProvenance: false };
  }
  if (!provenanceFile || !signatureFile || !publicKeyFile || !expectedSignerSha256) {
    throw new Error(
      "PLATFORM_ARTIFACT_PROVENANCE_FILE, PLATFORM_ARTIFACT_PROVENANCE_SIGNATURE_FILE, PLATFORM_ARTIFACT_PROVENANCE_PUBLIC_KEY_FILE, and PLATFORM_EXPECTED_ARTIFACT_PROVENANCE_SIGNER_SHA256 are required",
    );
  }
  const revokedRaw = env.PLATFORM_REVOKED_ARTIFACT_PROVENANCE_SIGNERS?.trim();
  const revokedSignerSha256s = revokedRaw
    ? revokedRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  return {
    requireArtifactProvenance: true,
    artifactProvenance: {
      provenanceJson: readFileSync(provenanceFile, "utf8"),
      signatureBase64: readFileSync(signatureFile, "utf8"),
      publicKeyPem: readFileSync(publicKeyFile, "utf8"),
      expectedSignerSha256,
      revokedSignerSha256s,
    },
  };
}

/**
 * Resolve the operator-provisioned identity only when a signed v2 lockfile is
 * present. Legacy lockfiles and bundled plugins retain their existing path.
 * In production or when provenance files are configured, Ed25519 artifact
 * provenance is verified before runtime activation.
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
  const provenance = resolveArtifactProvenance(env);
  const verified = await verifyRuntimeDeploymentIdentity({
    runtimeClient,
    verifierConnectionString: verifierUrl,
    application: VIBRESS_CORE_APPLICATION,
    installationId: asInstallationId(installationId),
    environment,
    artifactDigest,
    artifactProvenance: provenance.artifactProvenance,
    requireArtifactProvenance: provenance.requireArtifactProvenance,
  });

  if (!verified.installation.artifactDigest) {
    throw new Error("Deployment registry has no artifact digest for this installation");
  }
  return {
    application: VIBRESS_CORE_APPLICATION,
    installationId: verified.installation.id,
    environment: verified.installation.environment,
    artifactDigest,
    rolloutWindow: verified.rolloutWindow,
  };
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`${name} is required for Unified Manifest v2`);
  return value.trim();
}
