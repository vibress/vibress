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

export interface VerifyDeploymentIdentityOptions {
  readonly client: RegistryQueryable;
  readonly application: ApplicationDefinition;
  readonly installationId: InstallationId;
  readonly environment: string;
  readonly artifactDigest: string;
}

export interface VerifiedDeploymentIdentity {
  readonly registration: ApplicationRegistrationRecord;
  readonly installation: InstallationRegistrationRecord;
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
  if (installation.artifactDigest !== expectedArtifact) {
    throw new DeploymentVerificationError(
      `installation '${options.installationId}' is pinned to artifact '${installation.artifactDigest ?? "none"}', but this process is artifact '${expectedArtifact}'`,
    );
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

  return { registration, installation };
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
