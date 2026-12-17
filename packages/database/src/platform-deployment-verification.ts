import { createHash, createPublicKey, verify } from "node:crypto";
import {
  applicationDefinitionDigest,
  type ApplicationDefinition,
  type InstallationId,
} from "@vibress/platform-kernel";
import { Pool } from "pg";
import {
  InstallationMismatchError,
  PostgresApplicationRegistryStore,
  type ApplicationRegistrationRecord,
  type InstallationRegistrationRecord,
  type RegistryQueryable,
} from "./platform-application-registry";
import { assertSafePlatformDeploymentVerifierRole } from "./platform-deployment-verifier";

export class DeploymentVerificationError extends Error {
  constructor(reason: string) {
    super(`Deployment verification failed: ${reason}`);
    this.name = "DeploymentVerificationError";
  }
}

export interface ArtifactProvenanceAttestation {
  readonly schemaVersion: 1;
  readonly applicationId: string;
  readonly environment: string;
  readonly artifactDigest: string;
  readonly manifestDigest: string;
  readonly buildId: string;
  readonly sourceCommit: string;
  readonly builtAt: string;
}

export interface VerifyArtifactProvenanceInput {
  readonly provenanceJson: string;
  readonly signatureBase64: string;
  readonly publicKeyPem: string;
  readonly expectedSignerSha256: string;
  readonly revokedSignerSha256s?: readonly string[];
}

export interface DeploymentRolloutWindowRecord {
  readonly id: string;
  readonly applicationId: string;
  readonly installationId: string;
  readonly environment: string;
  readonly fromArtifactDigest: string;
  readonly toArtifactDigest: string;
  readonly fromLockfileSha256: string;
  readonly toLockfileSha256: string;
  readonly state: "rolling" | "completed" | "aborted";
  readonly startedAt: Date;
  readonly expiresAt: Date;
}

export interface VerifyDeploymentIdentityOptions {
  readonly client: RegistryQueryable;
  readonly application: ApplicationDefinition;
  readonly installationId: InstallationId;
  readonly environment: string;
  readonly artifactDigest: string;
  readonly artifactProvenance?: VerifyArtifactProvenanceInput | undefined;
  readonly requireArtifactProvenance?: boolean | undefined;
}

export interface VerifiedDeploymentIdentity {
  readonly registration: ApplicationRegistrationRecord;
  readonly installation: InstallationRegistrationRecord;
  readonly rolloutWindow?: DeploymentRolloutWindowRecord | undefined;
  readonly provenanceSignerSha256?: string | undefined;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function parseArtifactProvenance(raw: unknown): ArtifactProvenanceAttestation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    "schemaVersion",
    "applicationId",
    "environment",
    "artifactDigest",
    "manifestDigest",
    "buildId",
    "sourceCommit",
    "builtAt",
  ]);
  if (Object.keys(obj).some((k) => !allowedKeys.has(k))) return null;
  if (
    obj.schemaVersion !== 1 ||
    typeof obj.applicationId !== "string" ||
    obj.applicationId.length === 0 ||
    typeof obj.environment !== "string" ||
    obj.environment.length === 0 ||
    typeof obj.artifactDigest !== "string" ||
    !SHA256_HEX_RE.test(obj.artifactDigest) ||
    typeof obj.manifestDigest !== "string" ||
    !SHA256_HEX_RE.test(obj.manifestDigest) ||
    typeof obj.buildId !== "string" ||
    obj.buildId.length === 0 ||
    typeof obj.sourceCommit !== "string" ||
    obj.sourceCommit.length < 7 ||
    typeof obj.builtAt !== "string" ||
    obj.builtAt.length === 0
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    applicationId: obj.applicationId,
    environment: obj.environment,
    artifactDigest: obj.artifactDigest,
    manifestDigest: obj.manifestDigest,
    buildId: obj.buildId,
    sourceCommit: obj.sourceCommit,
    builtAt: obj.builtAt,
  };
}

export function computePublicKeySha256(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new DeploymentVerificationError("artifact provenance public key must be Ed25519");
  }
  return createHash("sha256")
    .update(key.export({ format: "der", type: "spki" }))
    .digest("hex");
}

export function verifyArtifactProvenanceAttestation(
  input: VerifyArtifactProvenanceInput & {
    readonly applicationId: string;
    readonly environment: string;
    readonly artifactDigest: string;
    readonly manifestDigest: string;
  },
): { readonly signerSha256: string; readonly attestation: ArtifactProvenanceAttestation } {
  let publicKey;
  let signerSha256: string;
  try {
    publicKey = createPublicKey(input.publicKeyPem);
    signerSha256 = computePublicKeySha256(input.publicKeyPem);
  } catch (err) {
    if (err instanceof DeploymentVerificationError) throw err;
    throw new DeploymentVerificationError("invalid Ed25519 artifact provenance public key");
  }
  const expectedSigner = input.expectedSignerSha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expectedSigner) || signerSha256 !== expectedSigner) {
    throw new DeploymentVerificationError(
      `artifact provenance signer '${signerSha256}' does not match expected '${expectedSigner}'`,
    );
  }
  if (input.revokedSignerSha256s?.some((s) => s.trim().toLowerCase() === signerSha256)) {
    throw new DeploymentVerificationError(`artifact provenance signer '${signerSha256}' is revoked`);
  }
  let signatureValid: boolean;
  try {
    signatureValid = verify(
      null,
      Buffer.from(input.provenanceJson, "utf8"),
      publicKey,
      Buffer.from(input.signatureBase64.trim(), "base64"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new DeploymentVerificationError("artifact provenance Ed25519 signature verification failed");
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(input.provenanceJson);
  } catch {
    throw new DeploymentVerificationError("artifact provenance payload is not valid JSON");
  }
  const att = parseArtifactProvenance(parsedRaw);
  if (!att) {
    throw new DeploymentVerificationError("artifact provenance payload failed schema validation");
  }
  if (att.applicationId !== input.applicationId) {
    throw new DeploymentVerificationError(
      `artifact provenance application '${att.applicationId}' does not match '${input.applicationId}'`,
    );
  }
  if (att.environment !== input.environment) {
    throw new DeploymentVerificationError(
      `artifact provenance environment '${att.environment}' does not match '${input.environment}'`,
    );
  }
  if (att.artifactDigest !== input.artifactDigest) {
    throw new DeploymentVerificationError(
      `artifact provenance digest '${att.artifactDigest}' does not match '${input.artifactDigest}'`,
    );
  }
  if (att.manifestDigest !== input.manifestDigest) {
    throw new DeploymentVerificationError(
      `artifact provenance manifest '${att.manifestDigest}' does not match '${input.manifestDigest}'`,
    );
  }
  return { signerSha256, attestation: att };
}

/**
 * Read-only startup proof that this process is the deployment the operator
 * provisioned. It never creates, repairs or updates registry or installation
 * state; the verifier role must not hold write privileges.
 */
export async function verifyDeploymentIdentity(
  options: VerifyDeploymentIdentityOptions,
): Promise<VerifiedDeploymentIdentity> {
  const expectedArtifact = options.artifactDigest.trim();
  if (expectedArtifact === "") {
    throw new DeploymentVerificationError(
      "a deployed artifact digest is required",
    );
  }

  const store = new PostgresApplicationRegistryStore(options.client);
  let installation: InstallationRegistrationRecord;
  try {
    installation = await store.verifyInstallation(
      options.installationId,
      options.application.id,
    );
  } catch (error) {
    if (error instanceof InstallationMismatchError) {
      throw new DeploymentVerificationError(error.message);
    }
    throw new DeploymentVerificationError(
      error instanceof Error ? error.message : "installation lookup failed",
    );
  }

  if (installation.environment !== options.environment) {
    throw new DeploymentVerificationError(
      `installation '${options.installationId}' is registered for environment '${installation.environment}', expected '${options.environment}'`,
    );
  }

  const rolloutWindow = await loadActiveRolloutWindow(
    options.client,
    options.installationId,
    options.application.id,
    options.environment,
  );
  if (installation.artifactDigest !== expectedArtifact) {
    const windowMatches =
      rolloutWindow !== undefined &&
      (rolloutWindow.fromArtifactDigest === expectedArtifact ||
        rolloutWindow.toArtifactDigest === expectedArtifact) &&
      (rolloutWindow.fromArtifactDigest === installation.artifactDigest ||
        rolloutWindow.toArtifactDigest === installation.artifactDigest);
    if (!windowMatches) {
      throw new DeploymentVerificationError(
        `installation '${options.installationId}' is pinned to artifact '${installation.artifactDigest ?? "none"}', but this process is artifact '${expectedArtifact}'`,
      );
    }
  }

  const registration = await store.load(options.application.id);
  if (!registration) {
    throw new DeploymentVerificationError(
      `application '${options.application.id}' has no persisted registration`,
    );
  }
  const deployedDigest = applicationDefinitionDigest(options.application);
  if (registration.manifestDigest !== deployedDigest) {
    throw new DeploymentVerificationError(
      `application '${options.application.id}' is registered with manifest ${registration.manifestDigest}, but the deployed code is ${deployedDigest}`,
    );
  }

  let provenanceSignerSha256: string | undefined;
  if (options.requireArtifactProvenance && !options.artifactProvenance) {
    throw new DeploymentVerificationError(
      "cryptographic artifact provenance attestation is required",
    );
  }
  if (options.artifactProvenance) {
    provenanceSignerSha256 = verifyArtifactProvenanceAttestation({
      ...options.artifactProvenance,
      applicationId: options.application.id,
      environment: options.environment,
      artifactDigest: expectedArtifact,
      manifestDigest: deployedDigest,
    }).signerSha256;
  }

  return { registration, installation, rolloutWindow, provenanceSignerSha256 };
}

async function loadActiveRolloutWindow(
  client: RegistryQueryable,
  installationId: string,
  applicationId: string,
  environment: string,
): Promise<DeploymentRolloutWindowRecord | undefined> {
  const regCheck = await client.query<{ rel: string | null }>(
    "SELECT to_regclass('public.platform_deployment_rollout_windows')::text AS rel",
  );
  if (!regCheck.rows[0]?.rel) return undefined;
  const result = await client.query<{
    id: string;
    application_id: string;
    installation_id: string;
    environment: string;
    from_artifact_digest: string;
    to_artifact_digest: string;
    from_lockfile_sha256: string;
    to_lockfile_sha256: string;
    state: "rolling" | "completed" | "aborted";
    started_at: Date | string;
    expires_at: Date | string;
  }>(
    `SELECT id, application_id, installation_id, environment,
            from_artifact_digest, to_artifact_digest,
            from_lockfile_sha256, to_lockfile_sha256,
            state, started_at, expires_at
       FROM public.platform_deployment_rollout_windows
      WHERE installation_id = $1
        AND application_id = $2
        AND environment = $3
        AND state = 'rolling'
        AND expires_at > now()
      LIMIT 1`,
    [installationId, applicationId, environment],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    id: row.id,
    applicationId: row.application_id,
    installationId: row.installation_id,
    environment: row.environment,
    fromArtifactDigest: row.from_artifact_digest,
    toArtifactDigest: row.to_artifact_digest,
    fromLockfileSha256: row.from_lockfile_sha256,
    toLockfileSha256: row.to_lockfile_sha256,
    state: row.state,
    startedAt: row.started_at instanceof Date ? row.started_at : new Date(row.started_at),
    expiresAt: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
  };
}

const DEPLOYMENT_REGISTRY_RELATIONS = [
  "platform_applications",
  "platform_installations",
  "platform_tenants",
  "platform_application_registrations",
  "platform_application_registry_changes",
  "platform_installation_changes",
  "platform_memberships",
  "platform_installation_tenant_bindings",
  "platform_installation_tenant_binding_audit",
  "platform_principal_oidc_identities",
  "platform_principal_oidc_identity_audit",
  "plugin_unified_module_installations",
  "plugin_unified_module_release_state",
  "plugin_unified_module_release_audit",
  "platform_deployment_rollout_windows",
] as const;

interface DatabaseIdentity {
  readonly current_user: string;
  readonly session_user: string;
  readonly database_name: string;
  readonly server_version: string;
  readonly server_address: string | null;
  readonly server_port: number | null;
  readonly in_recovery: boolean;
  readonly postmaster_started_epoch: string;
}

const DATABASE_IDENTITY_SQL = `
  SELECT current_user, session_user, current_database() AS database_name,
         current_setting('server_version_num') AS server_version,
         inet_server_addr()::text AS server_address, inet_server_port() AS server_port,
         pg_is_in_recovery() AS in_recovery,
         extract(epoch from pg_postmaster_start_time())::text AS postmaster_started_epoch
`;

/**
 * Resolves the registry identity through the separately provisioned read-only
 * verifier, and proves the runtime connection targets the same writable
 * PostgreSQL instance without granting either process registry write access.
 * The artifact digest is a deployment-config comparison, not independent
 * cryptographic artifact attestation.
 */
export async function verifyRuntimeDeploymentIdentity(
  options: Omit<VerifyDeploymentIdentityOptions, "client"> & {
    readonly verifierConnectionString: string;
    readonly runtimeClient: RegistryQueryable;
  },
): Promise<VerifiedDeploymentIdentity> {
  const verifier = new Pool({
    connectionString: options.verifierConnectionString,
    max: 1,
    connectionTimeoutMillis: 5_000,
    application_name: "vibress-deployment-identity-verifier",
  });

  try {
    await assertSafePlatformDeploymentVerifierRole(verifier);
    const [verifierDb, runtimeDb] = await Promise.all([
      verifier.query<DatabaseIdentity>(DATABASE_IDENTITY_SQL),
      options.runtimeClient.query<DatabaseIdentity>(DATABASE_IDENTITY_SQL),
    ]);
    const verifierIdentity = verifierDb.rows[0];
    const runtimeIdentity = runtimeDb.rows[0];
    if (!verifierIdentity || !runtimeIdentity) {
      throw new DeploymentVerificationError("database identity could not be resolved");
    }

    const verifierPrincipals = new Set([
      verifierIdentity.current_user,
      verifierIdentity.session_user,
    ]);
    if (
      verifierPrincipals.has(runtimeIdentity.current_user) ||
      verifierPrincipals.has(runtimeIdentity.session_user)
    ) {
      throw new DeploymentVerificationError(
        "the deployment verifier and runtime must use distinct database roles",
      );
    }

    const sameDatabase =
      verifierIdentity.database_name === runtimeIdentity.database_name &&
      verifierIdentity.server_version === runtimeIdentity.server_version &&
      verifierIdentity.server_address === runtimeIdentity.server_address &&
      verifierIdentity.server_port === runtimeIdentity.server_port &&
      verifierIdentity.postmaster_started_epoch === runtimeIdentity.postmaster_started_epoch;
    if (!sameDatabase || verifierIdentity.in_recovery || runtimeIdentity.in_recovery) {
      throw new DeploymentVerificationError(
        "the verifier and runtime must resolve to the same writable PostgreSQL instance",
      );
    }

    await assertRuntimeCannotWriteDeploymentRegistry(options.runtimeClient);
    return await verifyDeploymentIdentity({
      client: verifier,
      application: options.application,
      installationId: options.installationId,
      environment: options.environment,
      artifactDigest: options.artifactDigest,
      artifactProvenance: options.artifactProvenance,
      requireArtifactProvenance: options.requireArtifactProvenance,
    });
  } catch (error) {
    if (error instanceof DeploymentVerificationError) throw error;
    throw new DeploymentVerificationError(
      error instanceof Error ? error.message : "verifier registry lookup failed",
    );
  } finally {
    await verifier.end();
  }
}

async function assertRuntimeCannotWriteDeploymentRegistry(
  client: RegistryQueryable,
): Promise<void> {
  const result = await client.query<{ unsafe: boolean; missing: string[] }>(
    `WITH relations AS (
       SELECT name, to_regclass('public.' || name) AS relation
         FROM unnest($1::text[]) AS name
     ), identities AS (
       SELECT current_user::text AS role_name
       UNION SELECT session_user::text
     ), privileges AS (
       SELECT unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS privilege
     ), checks AS (
       SELECT i.role_name, r.name, p.privilege,
              has_table_privilege(i.role_name, r.relation, p.privilege)
              OR (p.privilege IN ('INSERT','UPDATE','REFERENCES')
                  AND has_any_column_privilege(i.role_name, r.relation, p.privilege)) AS allowed
         FROM identities i CROSS JOIN relations r CROSS JOIN privileges p
        WHERE r.relation IS NOT NULL
     ), privileged_function AS (
       SELECT EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN identities i
          WHERE n.nspname NOT IN ('pg_catalog','information_schema')
            AND p.prosecdef AND has_function_privilege(i.role_name, p.oid, 'EXECUTE')
       ) AS present
     ), privileged_sequence AS (
       SELECT EXISTS (
         SELECT 1 FROM pg_class s
           JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid
                          AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a','i')
           JOIN pg_class r ON r.oid = d.refobjid
           CROSS JOIN identities i
          WHERE s.relkind = 'S' AND r.relnamespace = 'public'::regnamespace
            AND r.relname = ANY($1::text[])
            AND CASE WHEN s.relkind = 'S'
              THEN has_sequence_privilege(i.role_name, s.oid, 'USAGE, UPDATE')
              ELSE false END
       ) AS present
     ), role_membership AS (
       SELECT EXISTS (
         SELECT 1 FROM identities i JOIN pg_roles r
           ON r.rolname <> i.role_name AND pg_has_role(i.role_name, r.oid, 'MEMBER')
       ) AS present
     )
     SELECT coalesce(bool_or(allowed), false)
              OR (SELECT present FROM privileged_function)
              OR (SELECT present FROM privileged_sequence)
              OR (SELECT present FROM role_membership) AS unsafe,
            ARRAY(SELECT name FROM relations WHERE relation IS NULL) AS missing
       FROM checks`,
    [DEPLOYMENT_REGISTRY_RELATIONS],
  );
  const row = result.rows[0];
  if (!row || row.missing.length > 0) {
    throw new DeploymentVerificationError(
      `deployment registry relations are missing: ${(row?.missing ?? []).join(", ") || "unknown"}`,
    );
  }
  if (row.unsafe) {
    throw new DeploymentVerificationError(
      "the runtime role can mutate deployment state, execute a SECURITY DEFINER function, or inherit another role",
    );
  }
}
