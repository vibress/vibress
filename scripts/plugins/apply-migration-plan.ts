/**
 * EXT-504: OFFLINE OPERATOR ONLY. Applies an independently approved physical
 * model migration through the existing transaction/ledger repository.
 * The separate check-migration-plan.ts remains unconditionally read-only.
 *
 * Quiesce ALL API/Worker replicas, take a verified signed backup, and mount
 * immutable signed operator release bytes before invoking this CLI.
 * Never run this from HTTP, an extension, or a live serving replica.
 */
import { Client, createOperatorDb } from "@vibress/database";
import {
  DrizzlePluginStorageMigrationRepository,
  PluginPhysicalSchemaMigrationService,
} from "@vibress/plugins";
import { readVerifiedOperatorMigrationPlan } from "./read-verified-migration-plan";
import { assertOperatorPhysicalMigrationConsent } from "./apply-migration-plan-consent";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  // Refuse unwanted flags and avoid even a signed filesystem read unless
  // the operator explicitly opted in to a quiesced schema change.
  if (process.env.VIBRESS_PLUGIN_RECOVERY_MAINTENANCE !== "1" ||
      process.env.VIBRESS_PLUGIN_SCHEMA_APPLY_ACK !== "1" ||
      args.length !== 3 || !args[0]) {
    throw new Error("Quiesced operator schema-change approval and three arguments required");
  }
  const plan = await readVerifiedOperatorMigrationPlan(args[0]);
  assertOperatorPhysicalMigrationConsent(args, process.env, plan);
  // The repository independently checks registered/inactive lifecycle,
  // installed version, forward-only migration ledger, model ownership, and
  // serializes concurrent attempts with a transaction-scoped advisory lock.
  const operatorUrl = process.env.VIBRESS_PLUGIN_PROVISION_DATABASE_URL;
  const operatorRole = process.env.VIBRESS_PLUGIN_PROVISION_ROLE;
  if (!operatorUrl || !operatorRole || operatorUrl === process.env.DATABASE_URL ||
      [process.env.POSTGRES_APP_USER || "vibress_app", process.env.POSTGRES_WORKER_USER || "vibress_worker",
        process.env.POSTGRES_USER || "vibress"].includes(operatorRole)) {
    throw new Error("A distinct approved plugin provisioner login is required");
  }
  const client = new Client({ connectionString: operatorUrl });
  try {
    await client.connect();
    const { rows: [role] } = await client.query<{
      login: string;
      allowed: boolean;
    }>(`SELECT current_user AS login,
             NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
               AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
               AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = pg_roles.oid)
               AND has_schema_privilege(current_user, 'public', 'CREATE') AS allowed
            FROM pg_roles WHERE rolname = current_user`);
    if (role?.login !== operatorRole || role.allowed !== true) {
      throw new Error("Plugin provisioner identity or role contract mismatch");
    }
    // Resolve implicit names in the established public schema, never a
    // per-login schema or a temporary schema first.
    await client.query("SET search_path = pg_catalog, public, pg_temp");
    const db = createOperatorDb(client);
    const servingRoles = [
      process.env.POSTGRES_APP_USER || "vibress_app",
      process.env.POSTGRES_WORKER_USER || "vibress_worker",
    ];
    if (new Set(servingRoles).size !== 2 || servingRoles.some((name) => !/^[a-z_][a-z0-9_]{0,62}$/.test(name))) {
      throw new Error("Invalid runtime role configuration");
    }
    const { rows: eligible } = await client.query(
      `SELECT rolname FROM pg_roles WHERE rolname::text = ANY($1::text[])
         AND rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
         AND NOT has_schema_privilege(oid, 'public', 'CREATE')`,
      [servingRoles],
    );
    if (eligible.length !== servingRoles.length) {
      throw new Error("Plugin DDL grants require two provisioned non-owner serving roles");
    }
    const repository = new DrizzlePluginStorageMigrationRepository(() => db, servingRoles, "public");
    const service = new PluginPhysicalSchemaMigrationService(repository);
    const result = await service.applyApprovedPhysical(plan);
    console.info(`Operator migration ${result}: ${plan.manifestId} ${plan.migrationId}.`);
  } finally {
    await client.end();
  }
}

void main().catch(() => {
  // No DB connection URI, private filesystem paths, secrets or payloads.
  console.error("Operator physical schema migration rejected; inspect protected operator logs");
  process.exitCode = 1;
});
