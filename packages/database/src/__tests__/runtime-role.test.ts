import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { getConfig } from "@vibress/config";
import {
  assertSafePlatformDeploymentVerifierRole,
  provisionPlatformDeploymentVerifierRole,
} from "../platform-deployment-verifier";
import { provisionRuntimeRole, readRuntimeRoleConfig } from "../runtime-role";
import * as schema from "../schema";
import { seedDatabase } from "../seed";

describe("runtime role configuration", () => {
  it("is skipped without a password", () => {
    expect(readRuntimeRoleConfig({})).toBeNull();
    expect(readRuntimeRoleConfig({ POSTGRES_APP_USER: "vibress_app" })).toBeNull();
  });

  it("defaults the role name and accepts a valid override", () => {
    expect(
      readRuntimeRoleConfig({ POSTGRES_APP_PASSWORD: "secret" }),
    ).toEqual({ roleName: "vibress_app", password: "secret" });
    expect(
      readRuntimeRoleConfig({
        POSTGRES_APP_PASSWORD: "secret",
        POSTGRES_APP_USER: "runtime_user_1",
      }),
    ).toEqual({ roleName: "runtime_user_1", password: "secret" });
  });

  it("rejects a role name that could require identifier quoting", () => {
    expect(() =>
      readRuntimeRoleConfig({
        POSTGRES_APP_PASSWORD: "secret",
        POSTGRES_APP_USER: 'bad"name',
      }),
    ).toThrow();
  });
});

const roleName = `vibress_app_test_${Date.now().toString(36)}`;
const password = `probe-${Date.now().toString(36)}`;

describe("least-privilege runtime role", () => {
  let owner: Client;
  let runtime: Client;
  let runtimeConnected = false;

  beforeAll(async () => {
    owner = new Client({ connectionString: getConfig().database.url });
    await owner.connect();
    await provisionRuntimeRole(owner, { roleName, password });

    const url = new URL(getConfig().database.url);
    url.username = roleName;
    url.password = password;
    runtime = new Client({ connectionString: url.toString() });
    await runtime.connect();
    runtimeConnected = true;
  });

  afterAll(async () => {
    if (runtimeConnected) {
      await runtime.end();
    }
    if (owner) {
      const role = owner.escapeIdentifier(roleName);
      await owner.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${role}`,
      );
      await owner.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${role}`,
      );
      await owner.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM ${role}`,
      );
      // Restore PostgreSQL's default PUBLIC function privilege on the shared test DB.
      await owner.query(
        "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC",
      );
      // Removes remaining grants and any tables the probe role created.
      await owner.query(`DROP OWNED BY ${role}`);
      await owner.query(`DROP ROLE ${role}`);
      await owner.end();
    }
  });

  it("is a non-privileged login role", async () => {
    const res = await owner.query(
      `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
         FROM pg_roles WHERE rolname = $1`,
      [roleName],
    );
    expect(res.rows[0]).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
    });
  });

  it("refuses to manage the migration/owner role", async () => {
    const current = await owner.query<{ user: string }>(
      "SELECT current_user AS user",
    );
    await expect(
      provisionRuntimeRole(owner, {
        roleName: current.rows[0]!.user,
        password: "irrelevant",
      }),
    ).rejects.toThrow(/differ from the migration\/owner role/);
  });

  it("has DML on core tables but not ownership", async () => {
    const res = await owner.query(
      `SELECT has_table_privilege($1, 'public.publications', 'SELECT') AS sel,
              has_table_privilege($1, 'public.publications', 'INSERT') AS ins,
              has_table_privilege($1, 'public.publications', 'UPDATE') AS upd,
              has_table_privilege($1, 'public.publications', 'DELETE') AS del,
              has_table_privilege($1, 'public.publications', 'TRUNCATE') AS trunc,
              pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c
         WHERE c.oid = 'public.publications'::regclass`,
      [roleName],
    );
    expect(res.rows[0]).toMatchObject({
      sel: true,
      ins: true,
      upd: true,
      del: true,
      trunc: false,
    });
    expect(res.rows[0]!.owner).not.toBe(roleName);
  });

  it("reads application data and cannot drop a core table", async () => {
    const read = await runtime.query(
      "SELECT count(*)::int AS count FROM publications",
    );
    expect(read.rows[0]!.count).toBeGreaterThanOrEqual(0);

    await expect(
      runtime.query('DROP TABLE "publications"'),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps deployment and unified-release registries read-only to runtime roles", async () => {
    const { rows: [privileges] } = await runtime.query(`
      SELECT has_table_privilege(current_user, 'public.platform_installations', 'SELECT') AS installation_read,
             has_table_privilege(current_user, 'public.platform_installations', 'INSERT,UPDATE,DELETE,TRUNCATE') AS installation_write,
             has_table_privilege(current_user, 'public.platform_application_registrations', 'SELECT') AS application_read,
             has_table_privilege(current_user, 'public.platform_application_registrations', 'INSERT,UPDATE,DELETE,TRUNCATE') AS application_write,
             has_table_privilege(current_user, 'public.plugin_unified_module_installations', 'SELECT') AS binding_read,
             has_table_privilege(current_user, 'public.plugin_unified_module_installations', 'INSERT,UPDATE,DELETE,TRUNCATE') AS binding_write,
             has_table_privilege(current_user, 'public.plugin_unified_module_release_state', 'SELECT') AS release_read,
             has_table_privilege(current_user, 'public.plugin_unified_module_release_state', 'INSERT,UPDATE,DELETE,TRUNCATE') AS release_write
    `);
    expect(privileges).toEqual({
      installation_read: true,
      installation_write: false,
      application_read: true,
      application_write: false,
      binding_read: true,
      binding_write: false,
      release_read: true,
      release_write: false,
    });
    await expect(runtime.query(
      "UPDATE public.platform_installations SET environment = environment WHERE false",
    )).rejects.toMatchObject({ code: "42501" });
    await expect(runtime.query(
      "UPDATE public.plugin_unified_module_installations SET state = state WHERE false",
    )).rejects.toMatchObject({ code: "42501" });
  });

  it("cannot create public schema objects or call privileged operator functions", async () => {
    await expect(runtime.query(
      'CREATE TABLE public."runtime_role_probe" ("id" text PRIMARY KEY)',
    )).rejects.toMatchObject({ code: "42501" });
    const { rows: [privileges] } = await runtime.query(`
      SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS ddl,
             has_function_privilege(current_user,
               'public.platform_schema_submit_plan(text,text,text,text)', 'EXECUTE') AS operator,
             has_function_privilege(current_user, 'public.similarity(text,text)', 'EXECUTE') AS search,
             has_table_privilege(current_user, 'public.plugin_schema_migrations', 'INSERT') AS write_ledger,
             has_any_column_privilege(current_user, 'public.platform_schema_registry', 'SELECT,INSERT,UPDATE') AS registry,
             has_table_privilege(current_user, 'public.platform_schema_migration_journal', 'DELETE') AS journal
    `);
    expect(privileges).toEqual({ ddl: false, operator: false, search: true, write_ledger: false, registry: false, journal: false });
  });

  it.runIf(process.env.AG02_DISPOSABLE_PG_CONFIRMED === "1")(
    "rejects effective PUBLIC DELETE on an operator-only relation",
    async () => {
      const { rows: [before] } = await runtime.query(`SELECT
        has_table_privilege(current_user, 'public.platform_schema_migration_journal', 'DELETE') AS operator_allowed,
        has_table_privilege(current_user, 'public.platform_installations', 'DELETE') AS deployment_allowed`);
      expect(before).toEqual({ operator_allowed: false, deployment_allowed: false });
      await owner.query("GRANT DELETE ON public.platform_schema_migration_journal TO PUBLIC");
      await owner.query("GRANT DELETE ON public.platform_installations TO PUBLIC");
      try {
        await expect(provisionRuntimeRole(owner, { roleName, password }))
          .rejects.toThrow("Runtime role retains unauthorized effective privileges");
      } finally {
        await owner.query("REVOKE DELETE ON public.platform_schema_migration_journal FROM PUBLIC");
        await owner.query("REVOKE DELETE ON public.platform_installations FROM PUBLIC");
      }
    },
  );

  it("reapplies the same policy without restoring a historical direct grant", async () => {
    const role = owner.escapeIdentifier(roleName);
    await owner.query(`GRANT CREATE ON SCHEMA public TO ${role}`);
    await owner.query(`GRANT EXECUTE ON FUNCTION public.platform_schema_submit_plan(text,text,text,text) TO ${role}`);
    await provisionRuntimeRole(owner, { roleName, password });
    await provisionRuntimeRole(owner, { roleName, password });
    const { rows: [privileges] } = await runtime.query(`
      SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS ddl,
             has_function_privilege(current_user,
               'public.platform_schema_submit_plan(text,text,text,text)', 'EXECUTE') AS operator
    `);
    expect(privileges).toEqual({ ddl: false, operator: false });
  });

  it("runs seedDatabase cleanly without DDL when migration-installed immutability trigger exists", async () => {
    const runtimeDb = drizzle(runtime, { schema });
    const { rows: [priv] } = await runtime.query<{ ddl: boolean }>(
      "SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS ddl",
    );
    expect(priv?.ddl).toBe(false);

    await expect(
      seedDatabase({ skipDevUsers: true, db: runtimeDb }),
    ).resolves.toBeUndefined();

    const { rows: triggers } = await runtime.query<{ tgenabled: string }>(
      `SELECT t.tgenabled
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid
         JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'comment_moderation_events'
          AND t.tgname = 'trg_immutable_comment_moderation_events'
          AND pn.nspname = 'public'
          AND p.proname = 'prevent_comment_moderation_events_mutation'
          AND NOT t.tgisinternal`,
    );
    expect(triggers).toHaveLength(1);
    expect(["O", "A"]).toContain(triggers[0]?.tgenabled);
  });
});

const verifierSuffix = `${Date.now().toString(36)}_${process.pid}`;
const staleSchema = `a04_stale_${verifierSuffix}`;
const staleTable = "stale_grant";
const staleSequence = "stale_grant_seq";

describe("least-privilege deployment verifier", () => {
  const verifierRole = `vibress_platform_verifier_probe_${verifierSuffix}`;
  const verifierPassword = `probe-${verifierSuffix}`;
  let owner: Client;
  let verifier: Client;

  async function tableExists(qualifiedName: string): Promise<boolean> {
    const { rows: [row] } = await owner.query<{ present: boolean }>(
      "SELECT to_regclass($1) IS NOT NULL AS present",
      [qualifiedName],
    );
    return Boolean(row?.present);
  }

  beforeAll(async () => {
    owner = new Client({ connectionString: getConfig().database.url });
    await owner.connect();
    await owner.query(
      `CREATE ROLE ${owner.escapeIdentifier(verifierRole)} LOGIN PASSWORD ${owner.escapeLiteral(verifierPassword)}`,
    );
    await owner.query(`CREATE SCHEMA ${owner.escapeIdentifier(staleSchema)}`);
    await owner.query(
      `CREATE TABLE ${owner.escapeIdentifier(staleSchema)}.${owner.escapeIdentifier(staleTable)} (id text primary key)`,
    );
    await owner.query(
      `CREATE SEQUENCE ${owner.escapeIdentifier(staleSchema)}.${owner.escapeIdentifier(staleSequence)}`,
    );

    const verifierIdentifier = owner.escapeIdentifier(verifierRole);
    for (const table of [
      "platform_application_registry_changes",
      "platform_memberships",
      "platform_applications",
      "platform_installation_changes",
      "platform_crm_customers",
    ]) {
      if (await tableExists(`public.${table}`)) {
        await owner.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO ${verifierIdentifier}`,
        );
      }
    }
    await owner.query(
      `GRANT SELECT ON ${owner.escapeIdentifier(staleSchema)}.${owner.escapeIdentifier(staleTable)} TO ${verifierIdentifier}`,
    );
    await owner.query(
      `GRANT USAGE ON SEQUENCE ${owner.escapeIdentifier(staleSchema)}.${owner.escapeIdentifier(staleSequence)} TO ${verifierIdentifier}`,
    );

    await provisionPlatformDeploymentVerifierRole(owner, {
      roleName: verifierRole,
      password: verifierPassword,
    });

    const url = new URL(getConfig().database.url);
    url.username = verifierRole;
    url.password = verifierPassword;
    verifier = new Client({ connectionString: url.toString() });
    await verifier.connect();
  });

  afterAll(async () => {
    if (verifier) await verifier.end().catch(() => undefined);
    if (owner) {
      await owner
        .query(`DROP SCHEMA IF EXISTS ${owner.escapeIdentifier(staleSchema)} CASCADE`)
        .catch(() => undefined);
      await owner
        .query(`DROP OWNED BY ${owner.escapeIdentifier(verifierRole)}`)
        .catch(() => undefined);
      await owner
        .query(`DROP ROLE IF EXISTS ${owner.escapeIdentifier(verifierRole)}`)
        .catch(() => undefined);
      await owner.end();
    }
  });

  it("revokes stale public and non-public grants and allows only the three deployment relations", async () => {
    const { rows: [effective] } = await verifier.query<{
      installations_select: boolean;
      registrations_select: boolean;
      windows_select: boolean;
      stale_public_select: boolean;
      installations_write: boolean;
    }>(
      `SELECT
         has_table_privilege(current_user, 'public.platform_installations', 'SELECT') AS installations_select,
         has_table_privilege(current_user, 'public.platform_application_registrations', 'SELECT') AS registrations_select,
         has_table_privilege(current_user, 'public.platform_deployment_rollout_windows', 'SELECT') AS windows_select,
         (
           SELECT bool_or(
             CASE
               WHEN to_regclass('public.' || allowed.table_name) IS NULL THEN false
               ELSE has_table_privilege(current_user, 'public.' || allowed.table_name, 'SELECT')
             END
           )
           FROM unnest($1::text[]) AS allowed(table_name)
         ) AS stale_public_select,
         (
           has_table_privilege(current_user, 'public.platform_installations', 'INSERT')
           OR has_table_privilege(current_user, 'public.platform_installations', 'UPDATE')
           OR has_table_privilege(current_user, 'public.platform_installations', 'DELETE')
         ) AS installations_write`,
        [
          [
            "platform_application_registry_changes",
            "platform_memberships",
            "platform_applications",
            "platform_installation_changes",
            "platform_crm_customers",
          ],
        ],
      );

    expect(effective).toMatchObject({
      installations_select: true,
      registrations_select: true,
      windows_select: true,
      stale_public_select: false,
      installations_write: false,
    });

    await expect(
      verifier.query("SELECT id FROM public.platform_crm_customers LIMIT 0"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      verifier.query(
        "UPDATE public.platform_installations SET environment = environment WHERE false",
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      verifier.query(`SELECT id FROM ${staleSchema}.${staleTable} LIMIT 0`),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      verifier.query(`SELECT nextval('${staleSchema}.${staleSequence}')`),
    ).rejects.toMatchObject({ code: "42501" });

    const attributes = await assertSafePlatformDeploymentVerifierRole(verifier);
    expect(attributes.currentUser).toBe(verifierRole);
  });
});
