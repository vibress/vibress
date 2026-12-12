import type { ClientBase } from "pg";

export interface RuntimeRoleConfig {
  roleName: string;
  password: string;
}

const ROLE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

export function readRuntimeRoleConfig(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeRoleConfig | null {
  const password = env.POSTGRES_APP_PASSWORD?.trim();
  if (!password) {
    return null;
  }
  const roleName = env.POSTGRES_APP_USER?.trim() || "vibress_app";
  if (!ROLE_NAME_PATTERN.test(roleName)) {
    throw new Error(
      "POSTGRES_APP_USER must be lowercase letters, digits, and underscores (max 63 chars)",
    );
  }
  return { roleName, password };
}

export function readWorkerRuntimeRoleConfig(env: NodeJS.ProcessEnv = process.env): RuntimeRoleConfig | null {
  return readRuntimeRoleConfig({
    POSTGRES_APP_USER: env.POSTGRES_WORKER_USER || "vibress_worker",
    POSTGRES_APP_PASSWORD: env.POSTGRES_WORKER_PASSWORD,
  });
}

// None of these routines is called as an ordinary API/Worker SQL function.
// Triggers continue to fire without a runtime EXECUTE grant. Schema-operator
// entrypoints use their separate, explicitly provisioned role contracts.
const privateFunctions = [
  "prevent_comment_moderation_events_mutation()",
  "vibress_plugin_storage_append_only()",
  "platform_legacy_cms_identity_guard()",
  "platform_schema_trusted_actor_registry_guard()",
  "platform_schema_revocation_audit_immutability_guard()",
  "platform_schema_plan_provenance_guard()",
  "platform_schema_approval_provenance_guard()",
  "platform_schema_revocation_audit_guard()",
  "platform_schema_submit_plan(text,text,text,text)",
  "platform_schema_approve_operation(text,text,text,timestamptz)",
  "platform_schema_revoke_operation(text,text,timestamptz)",
] as const;

const operatorRelations = [
  "platform_schema_registry",
  "platform_schema_plans",
  "platform_schema_approvals",
  "platform_schema_migration_journal",
  "platform_schema_trusted_actors",
  "platform_schema_revocation_audit",
  "platform_applications",
  "platform_application_registry_changes",
  "platform_installation_changes",
  "platform_memberships",
  "platform_tenants",
  "platform_installation_tenant_bindings",
  "platform_installation_tenant_binding_audit",
  "platform_principal_oidc_identities",
  "platform_principal_oidc_identity_audit",
];
const deploymentReadRelations = [
  "platform_installations",
  "platform_application_registrations",
  "platform_deployment_rollout_windows",
  "plugin_unified_module_installations",
  "plugin_unified_module_release_state",
  "plugin_unified_module_release_audit",
];
const noRuntimeWriteRelations = [...operatorRelations, ...deploymentReadRelations];
const pluginLedgers = ["plugin_schema_migrations", "plugin_storage_models", "plugin_storage_physical_models"];

/** Provisioning is atomic. Retry the same configuration from a fresh
 * connection if a transport failure makes the commit result uncertain.
 */
export async function provisionRuntimeRole(client: ClientBase, config: RuntimeRoleConfig): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(1929389, 2)");
    await provisionInTransaction(client, config);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function provisionInTransaction(
  client: ClientBase,
  { roleName, password }: RuntimeRoleConfig,
): Promise<void> {
  if (typeof roleName !== "string" || !ROLE_NAME_PATTERN.test(roleName)) {
    throw new Error("Invalid runtime role name");
  }
  if (!password) {
    throw new Error("Runtime role password must not be empty");
  }

  const current = await client.query<{ current_user: string }>(
    "SELECT current_user",
  );
  if (current.rows[0]?.current_user === roleName) {
    throw new Error(
      "POSTGRES_APP_USER must differ from the migration/owner role",
    );
  }

  const role = client.escapeIdentifier(roleName);
  const quotedPassword = client.escapeLiteral(password);

  const existing = await client.query<{ rolsuper: boolean }>(
    "SELECT rolsuper FROM pg_roles WHERE rolname = $1",
    [roleName],
  );
  if (existing.rows[0]?.rolsuper) {
    // Demoting an unrelated existing superuser would be destructive.
    throw new Error("Refusing to manage an existing superuser as the runtime role");
  }
  if (existing.rowCount) {
    const inherited = await client.query(
      "SELECT 1 FROM pg_auth_members WHERE member = $1::regrole", [roleName],
    );
    if (inherited.rowCount) throw new Error("Runtime role has memberships; refusing to repurpose it");
    await client.query(`ALTER ROLE ${role} LOGIN PASSWORD ${quotedPassword}`);
  } else {
    await client.query(`CREATE ROLE ${role} LOGIN PASSWORD ${quotedPassword}`);
  }
  await client.query(
    `ALTER ROLE ${role} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
  );

  const databaseRow = await client.query<{ name: string }>(
    "SELECT current_database() AS name",
  );
  const databaseName = databaseRow.rows[0]?.name;
  if (!databaseName) {
    throw new Error("Unable to resolve the current database");
  }
  const database = client.escapeIdentifier(databaseName);

  // Transfer only ledgered physical plugin tables from legacy runtime
  // ownership. ALTER OWNER preserves the table OID, rows, grants and indexes.
  const owned = await client.query<{ name: string; plugin_table: boolean }>(
    `SELECT c.relname AS name, (c.relkind = 'r' AND c.relname ~ '^ext_[0-9a-f]{40}$'
         AND EXISTS (SELECT 1 FROM public.plugin_storage_physical_models m
                     WHERE m.table_name = c.relname)) AS plugin_table
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relowner = $1::regrole
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname`, [roleName],
  );
  if (owned.rows.some((item) => !item.plugin_table)) {
    throw new Error("Runtime role owns unrecognized database objects");
  }
  for (const item of owned.rows) {
    await client.query(`ALTER TABLE public.${client.escapeIdentifier(item.name)} OWNER TO CURRENT_USER`);
  }

  await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
  await client.query(`REVOKE CREATE ON DATABASE ${database} FROM ${role}`);
  await client.query(`REVOKE CREATE ON SCHEMA public FROM ${role}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);

  // Keep the existing CMS table DML contract, but never grant owner-context
  // views or foreign tables via a blanket ALL TABLES grant.
  const relations = await client.query<{ name: string; allowed: boolean }>(
    `SELECT c.relname AS name, (c.relkind IN ('r', 'p') OR
         (c.relkind = 'v' AND coalesce(c.reloptions, '{}') @> ARRAY['security_invoker=true'])) AS allowed
       FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
         AND c.relkind IN ('r','p','v','m','f') ORDER BY c.relname`,
  );
  for (const relation of relations.rows) {
    const object = `public.${client.escapeIdentifier(relation.name)}`;
    if (!relation.allowed || operatorRelations.includes(relation.name)) {
      await client.query(`REVOKE ALL PRIVILEGES ON ${object} FROM ${role}`);
    } else if (
      deploymentReadRelations.includes(relation.name) ||
      pluginLedgers.includes(relation.name)
    ) {
      await client.query(`REVOKE ALL PRIVILEGES ON ${object} FROM ${role}`);
      await client.query(`GRANT SELECT ON ${object} TO ${role}`);
    } else {
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${object} TO ${role}`);
    }
  }
  await client.query(
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,
  );
  const protectedSequences = await client.query<{ name: string }>(
    `SELECT DISTINCT s.relname AS name
       FROM pg_class s
       JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid
                      AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a','i')
       JOIN pg_class r ON r.oid = d.refobjid
      WHERE s.relkind = 'S' AND r.relnamespace = 'public'::regnamespace
        AND r.relname = ANY($1::text[])`,
    [noRuntimeWriteRelations],
  );
  for (const sequence of protectedSequences.rows) {
    await client.query(
      `REVOKE ALL PRIVILEGES ON SEQUENCE public.${client.escapeIdentifier(sequence.name)} FROM ${role}`,
    );
  }
  // Remove the previous direct blanket grant and its default. The only
  // reviewed application dependency in public is pg_trgm (search).
  await client.query(`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM ${role}`);
  for (const signature of privateFunctions) {
    const present = await client.query("SELECT to_regprocedure($1) IS NOT NULL AS present", [`public.${signature}`]);
    if (present.rows[0]?.present) {
      await client.query(`REVOKE EXECUTE ON FUNCTION public.${signature} FROM PUBLIC`);
    }
  }
  await client.query("ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC");
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM ${role}`,
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM ${role}`,
  );

  // pg_trgm remains an invoker-only extension; refuse any accidental
  // effective access to application routines (direct, inherited or PUBLIC).
  const unsafe = await client.query<{ unsafe: boolean }>(
    `SELECT has_database_privilege($1, current_database(), 'CREATE')
         OR EXISTS (
              SELECT FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_temp_%'
                AND has_schema_privilege($1, n.oid, 'CREATE')
            )
         OR EXISTS (
              SELECT FROM pg_shdepend d
               WHERE d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
                 AND d.refclassid = 'pg_authid'::regclass AND d.refobjid = $1::regrole
                 AND d.deptype = 'o'
            )
         OR EXISTS (
              SELECT FROM pg_class c
               WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f')
                 AND (
                   has_table_privilege($1, c.oid, 'TRUNCATE, TRIGGER, REFERENCES')
                   OR (
                     (c.relname::text = ANY($2::text[]) OR c.relkind IN ('m','f') OR
                       (c.relkind = 'v' AND NOT coalesce(c.reloptions, '{}') @> ARRAY['security_invoker=true']))
                     AND (has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
                          OR has_table_privilege($1, c.oid, 'DELETE'))
                   )
                   OR (c.relname::text = ANY($3::text[]) AND
                       (has_any_column_privilege($1, c.oid, 'INSERT, UPDATE, REFERENCES') OR
                        has_table_privilege($1, c.oid, 'DELETE')))
                   OR (c.relname::text = ANY($4::text[]) AND
                       (has_any_column_privilege($1, c.oid, 'INSERT, UPDATE, REFERENCES') OR
                        has_table_privilege($1, c.oid, 'DELETE')))
                 )
            )
         OR EXISTS (
              SELECT FROM pg_class s
                JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid
                               AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a','i')
                JOIN pg_class r ON r.oid = d.refobjid
               WHERE s.relkind = 'S' AND r.relnamespace = 'public'::regnamespace
                 AND r.relname = ANY($5::text[])
                 AND CASE WHEN s.relkind = 'S'
                   THEN has_sequence_privilege($1, s.oid, 'USAGE, SELECT, UPDATE')
                   ELSE false END
            )
         OR EXISTS (
              SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg_%'
                 AND has_schema_privilege($1, n.oid, 'USAGE')
                 AND has_function_privilege($1, p.oid, 'EXECUTE')
                 AND (p.prosecdef OR NOT EXISTS (
                      SELECT FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
                       WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                         AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
                         AND e.extname = 'pg_trgm'
                 ))
            ) AS unsafe`, [roleName, operatorRelations, pluginLedgers, deploymentReadRelations, noRuntimeWriteRelations],
  );
  if (unsafe.rows[0]?.unsafe !== false) throw new Error("Runtime role retains unauthorized effective privileges");
}
