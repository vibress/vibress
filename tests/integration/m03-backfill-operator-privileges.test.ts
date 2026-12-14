// @vitest-environment node
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { migrateDisposableD02C01 } from "../../packages/database/src/__tests__/fixtures/m03-d02c01-migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const disposable = process.env.VIBRESS_DISPOSABLE_ONLY === "true";
const connectionString = process.env.VIBRESS_DISPOSABLE_PG16_URL;
const parsed = connectionString ? new URL(connectionString) : null;
const loopback = parsed !== null && ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname);
const enabled = disposable && loopback && parsed?.pathname === "/postgres";
const prefix = "d02c01_" + randomBytes(5).toString("hex");
const password = randomBytes(18).toString("hex");
const workspaces = new Map<string, { database: string; operator: string; runtime: string; worker: string; installation: string; secondInstallation: string }>();
const activeAdmins: Client[] = [];
let root: Client | undefined;

const migration = (name: string) => readFileSync(path.resolve(process.cwd(), "packages/database/migrations", name), "utf8");
const ident = (db: Client, value: string) => db.escapeIdentifier(value);
const literal = (db: Client, value: string) => db.escapeLiteral(value);

async function connect(database: string, role?: string): Promise<Client> {
  if (!connectionString) throw new Error("explicit disposable PostgreSQL URL required");
  const url = new URL(connectionString);
  url.pathname = "/" + database;
  if (role) {
    url.username = role;
    url.password = password;
  }
  const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 4_000 });
  await client.connect();
  return client;
}

async function createRole(role: string): Promise<void> {
  if (!root) throw new Error("disposable cluster connection not initialized");
  await root.query(`CREATE ROLE ${ident(root, role)} LOGIN PASSWORD ${literal(root, password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
}

async function makeDatabase(flavor: "fresh" | "upgrade") {
  if (!root) throw new Error("disposable cluster connection not initialized");
  const database = `${prefix}_${flavor}`;
  const operator = `${prefix}_${flavor}_operator`;
  const runtime = `${prefix}_${flavor}_runtime`;
  const worker = `${prefix}_${flavor}_worker`;
  const installation = `${prefix}_${flavor}_install`;
  const secondInstallation = `${prefix}_${flavor}_install2`;
  for (const role of [operator, runtime, worker]) await createRole(role);
  await root.query(`CREATE DATABASE ${ident(root, database)}`);
  await root.query(`REVOKE CONNECT ON DATABASE ${ident(root, database)} FROM PUBLIC`);
  for (const role of [operator, runtime, worker]) await root.query(`GRANT CONNECT ON DATABASE ${ident(root, database)} TO ${ident(root, role)}`);
  const admin = await connect(database);
  activeAdmins.push(admin);
  if (flavor === "upgrade") {
    await admin.query("CREATE TABLE public.platform_applications(id text PRIMARY KEY,name text NOT NULL)");
    await admin.query("CREATE TABLE public.platform_installations(id text PRIMARY KEY,application_id text NOT NULL REFERENCES public.platform_applications(id),environment text NOT NULL)");
    await admin.query(migration("0059_platform_schema_execution_registry.sql"));
    await admin.query(migration("0060_platform_schema_authenticated_approvals.sql"));
    await admin.query(migration("0069_platform_schema_backfill_recovery.sql"));
    await admin.query(migration("0070_backfill_recovery_protocol_state.sql"));
  } else {
    await migrateDisposableD02C01(admin, path.resolve(process.cwd(), "packages/database/migrations"));
  }
  await admin.query("INSERT INTO public.platform_applications(id,name) VALUES($1,'fixture app'),($2,'fixture app 2')", [prefix + "_app", prefix + "_app2"]);
  await admin.query("INSERT INTO public.platform_installations(id,application_id,environment) VALUES($1,$2,'test'),($3,$4,'development')",
    [installation, prefix + "_app", secondInstallation, prefix + "_app2"]);

  if (flavor === "upgrade") {
    await admin.query("INSERT INTO public.platform_schema_registry(installation_id,application_id,environment,database_name,operator_role,runtime_role,manifest,manifest_digest) VALUES($1,$2,'test',$3,$4,$5,'{}',$6)",
      [installation, prefix + "_app", database, operator, runtime, "a".repeat(64)]);
    await admin.query("INSERT INTO public.platform_schema_backfill_recovery_epochs(installation_id,epoch_id,proof_digest) VALUES($1,$2,$3)",
      [installation, "00000000-0000-4000-8000-000000000101", "b".repeat(64)]);
    await admin.query(
      `INSERT INTO public.platform_schema_backfill_operations
       (installation_id,operation_id,kind,plan_digest,approval_id,manifest_digest,physical_digest,tenant_id,resource_id,column_name,target_value,row_ids,before_rows_digest,expected_rows_digest,unchanged_data_digest,receipt_digest,progress_digest,previous_epoch,transaction_id,external_ledger_id,external_ledger_sequence,external_ledger_head)
       VALUES($1,$2,'BACKFILL',$3,$4,$5,$6,'tenant_a','customers','website','https://example.test',ARRAY[$7::uuid],$8,$9,$10,$11,$12,$13,'741'::xid8,$14,3,$15)`,
      [installation, "00000000-0000-4000-8000-000000000102", "c".repeat(64), "00000000-0000-4000-8000-000000000103",
       "a".repeat(64), "d".repeat(64), "00000000-0000-4000-8000-000000000104", "e".repeat(64), "f".repeat(64),
       "1".repeat(64), "2".repeat(64), "3".repeat(64), "00000000-0000-4000-8000-000000000101",
       "00000000-0000-4000-8000-000000000105", "4".repeat(64)]);
    await admin.query(
      `INSERT INTO public.platform_schema_backfill_progress
       (installation_id,source_operation_id,revision_digest,tenant_id,resource_id,column_name,target_value,row_ids)
       VALUES($1,$2,$3,'tenant_a','customers','website','https://example.test',ARRAY[$4::uuid])`,
      [installation, "00000000-0000-4000-8000-000000000102", "c".repeat(64), "00000000-0000-4000-8000-000000000104"]);
    await admin.query(migration("0071_platform_schema_backfill_operator_privileges.sql"));
  } else {
    // Fresh install: no pre-existing registry rows. The post-migration registry
    // insert must enroll/grant atomically through the owner-only trigger.
    const secondOperator = `${prefix}_second_operator`;
    const secondRuntime = `${prefix}_second_runtime`;
    await createRole(secondOperator);
    await createRole(secondRuntime);
    await root!.query(`GRANT CONNECT ON DATABASE ${ident(root!, database)} TO ${ident(root!, secondOperator)}, ${ident(root!, secondRuntime)}`);
    await admin.query("INSERT INTO public.platform_schema_registry(installation_id,application_id,environment,database_name,operator_role,runtime_role,manifest,manifest_digest) VALUES($1,$2,'test',$3,$4,$5,'{}',$6),($7,$8,'development',$3,$9,$10,'{}',$6)",
      [installation, prefix + "_app", database, operator, runtime, "a".repeat(64), secondInstallation, prefix + "_app2", secondOperator, secondRuntime]);
  }
  await admin.end();
  activeAdmins.splice(activeAdmins.indexOf(admin), 1);
  workspaces.set(flavor, { database, operator, runtime, worker, installation, secondInstallation });
}

async function dropDatabase(database: string): Promise<void> {
  if (!root) return;
  await root.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [database]);
  await root.query(`DROP DATABASE IF EXISTS ${ident(root, database)}`);
}

const suite = enabled ? describe : describe.skip;
suite("D02-C01 PostgreSQL 16 backfill operator privileges", () => {
  beforeAll(async () => {
    if (!enabled || !connectionString) return;
    root = new Client({ connectionString, connectionTimeoutMillis: 4_000 });
    await root.connect();
    const identity = (await root.query<{ version: number; superuser: boolean; database: string }>(
      "SELECT current_setting('server_version_num')::int AS version,(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,current_database() AS database")).rows[0];
    if (!identity || identity.version < 160000 || identity.version >= 170000 || !identity.superuser || identity.database !== "postgres") {
      throw new Error("requires explicit disposable PostgreSQL 16 superuser URL to database postgres");
    }
    await makeDatabase("upgrade");
    await makeDatabase("fresh");
  }, 120_000);

  afterAll(async () => {
    if (root) {
      for (const admin of activeAdmins.splice(0)) await admin.end().catch(() => undefined);
      const databases = (await root.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1", [prefix + "%"])).rows;
      for (const database of databases) await dropDatabase(database.datname);
      const roles = (await root.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE rolname LIKE $1", [prefix + "%"])).rows;
      const memberships = (await root.query<{ member: string; granted: string }>(
        "SELECT member.rolname AS member,granted.rolname AS granted FROM pg_auth_members m " +
        "JOIN pg_roles member ON member.oid=m.member JOIN pg_roles granted ON granted.oid=m.roleid " +
        "WHERE member.rolname LIKE $1 OR granted.rolname LIKE $1", [prefix + "%"])).rows;
      for (const membership of memberships) await root.query(`REVOKE ${ident(root, membership.granted)} FROM ${ident(root, membership.member)}`);
      for (const role of roles) await root.query(`DROP ROLE IF EXISTS ${ident(root, role.rolname)}`);
      await root.end();
      root = undefined;
    }
  }, 60_000);

  it("enrolls only the dedicated operator, uses RLS install scope, and is idempotent", async () => {
    const { database, operator, installation, secondInstallation } = workspaces.get("fresh")!;
    const admin = await connect(database);
    const op = await connect(database, operator);
    try {
      const own = await op.query("SELECT installation_id,operator_role FROM public.platform_schema_backfill_operator_enrollments");
      expect(own.rows).toEqual([{ installation_id: installation, operator_role: operator }]);
      expect((await op.query("SELECT * FROM public.platform_schema_backfill_operator_enrollments WHERE installation_id=$1", [secondInstallation])).rowCount).toBe(0);
      await admin.query("SELECT public.platform_schema_enroll_backfill_operator_v1($1)", [installation]);
      await admin.query("SELECT public.platform_schema_enroll_backfill_operator_v1($1)", [installation]);
      await expect(op.query("SELECT public.platform_schema_enroll_backfill_operator_v1($1)", [installation])).rejects.toMatchObject({ code: "42501" });
      const grantAuthority = (await op.query<{ current_user: string; owner: string; grantable: boolean }>(
        "SELECT current_user,pg_get_userbyid(c.relowner) AS owner,has_table_privilege(current_user,c.oid,'SELECT WITH GRANT OPTION') AS grantable " +
        "FROM pg_class c WHERE c.oid='public.platform_schema_backfill_operations'::regclass")).rows[0];
      expect(grantAuthority?.current_user).toBe(operator);
      expect(grantAuthority?.owner).not.toBe(operator);
      expect(grantAuthority?.grantable).toBe(false);
      await op.query("GRANT SELECT ON public.platform_schema_backfill_operations TO " + ident(op, `${prefix}_fresh_worker`));
      expect((await admin.query("SELECT has_table_privilege($1,'public.platform_schema_backfill_operations','SELECT') AS allowed",
        [`${prefix}_fresh_worker`])).rows[0]?.allowed).toBe(false);
      expect((await admin.query("SELECT installation_id,operator_role FROM public.platform_schema_backfill_operator_enrollments WHERE installation_id=$1", [installation])).rows)
        .toEqual([{ installation_id: installation, operator_role: operator }]);
      await op.query("INSERT INTO public.platform_schema_backfill_recovery_epochs(installation_id,epoch_id,proof_digest) VALUES($1,$2,$3)",
        [installation, "00000000-0000-4000-8000-000000000201", "1".repeat(64)]);
      await expect(op.query("INSERT INTO public.platform_schema_backfill_recovery_epochs(installation_id,epoch_id,proof_digest,protocol_state) VALUES($1,$2,$3,'ACTIVE')",
        [installation, "00000000-0000-4000-8000-000000000205", "5".repeat(64)])).rejects.toMatchObject({ code: "42501" });
      await expect(op.query("UPDATE public.platform_schema_backfill_recovery_epochs SET protocol_state='ACTIVE' WHERE installation_id=$1", [installation]))
        .rejects.toMatchObject({ code: "42501" });
      expect((await admin.query("SELECT protocol_state FROM public.platform_schema_backfill_recovery_epochs WHERE installation_id=$1", [installation])).rows[0]?.protocol_state).toBe("FENCED");
      await expect(op.query("INSERT INTO public.platform_schema_backfill_recovery_epochs(installation_id,epoch_id,proof_digest) VALUES($1,$2,$3)",
        [secondInstallation, "00000000-0000-4000-8000-000000000202", "2".repeat(64)])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await op.end();
      await admin.end();
    }
  });

  it("grants only the required effective table/column privileges and denies PUBLIC/runtime/worker access", async () => {
    const { database, operator, runtime, worker } = workspaces.get("upgrade")!;
    const admin = await connect(database);
    try {
      const evidence = (await admin.query<{ relation: string; operator_acl: string[]; runtime_can_read: boolean; worker_can_insert: boolean;
        operator_select: boolean; operator_insert: boolean; operator_update: boolean; operator_delete: boolean; operator_truncate: boolean;
        operator_references: boolean; operator_trigger: boolean; operator_grantable: boolean;
        epoch_update_protocol: boolean; epoch_update_installation: boolean; progress_update_chunks: boolean; progress_update_identity: boolean;
        runtime_update: boolean; worker_update: boolean; rls: boolean; force_rls: boolean;
      }>(
        `SELECT c.relname AS relation,
          ARRAY(SELECT CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END||':'||x.privilege_type||':'||x.is_grantable::text FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) x ORDER BY 1) AS operator_acl,
          has_table_privilege($1,c.oid,'SELECT') AS runtime_can_read,has_table_privilege($2,c.oid,'INSERT') AS worker_can_insert,
          has_table_privilege($3,c.oid,'SELECT') AS operator_select,
          CASE WHEN c.relname='platform_schema_backfill_operations' THEN has_table_privilege($3,c.oid,'INSERT')
               ELSE has_column_privilege($3,c.oid,'installation_id','INSERT') END AS operator_insert,
          has_table_privilege($3,c.oid,'UPDATE') AS operator_update,
          has_table_privilege($3,c.oid,'DELETE') AS operator_delete,has_table_privilege($3,c.oid,'TRUNCATE') AS operator_truncate,
          has_table_privilege($3,c.oid,'REFERENCES') AS operator_references,has_table_privilege($3,c.oid,'TRIGGER') AS operator_trigger,
          has_table_privilege($3,c.oid,'SELECT WITH GRANT OPTION') OR has_table_privilege($3,c.oid,'INSERT WITH GRANT OPTION') OR
            has_table_privilege($3,c.oid,'UPDATE WITH GRANT OPTION') AS operator_grantable,
          has_column_privilege($3,'public.platform_schema_backfill_recovery_epochs','protocol_state','UPDATE') AS epoch_update_protocol,
          has_column_privilege($3,'public.platform_schema_backfill_recovery_epochs','installation_id','UPDATE') AS epoch_update_installation,
          has_column_privilege($3,'public.platform_schema_backfill_progress','chunks','UPDATE') AS progress_update_chunks,
          has_column_privilege($3,'public.platform_schema_backfill_progress','revision_digest','UPDATE') AS progress_update_identity,
          has_table_privilege($1,c.oid,'UPDATE') AS runtime_update,has_table_privilege($2,c.oid,'UPDATE') AS worker_update,
          c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname = ANY($4::name[]) ORDER BY c.relname`,
        [runtime, worker, operator, ["platform_schema_backfill_operator_enrollments", "platform_schema_backfill_recovery_epochs", "platform_schema_backfill_operations", "platform_schema_backfill_progress"]],
      )).rows;
      expect(evidence).toHaveLength(4);
      for (const row of evidence) {
        expect(row.operator_update).toBe(false);
        expect(row.operator_delete).toBe(false);
        expect(row.operator_truncate).toBe(false);
        expect(row.operator_references).toBe(false);
        expect(row.operator_trigger).toBe(false);
        expect(row.operator_grantable).toBe(false);
        expect(row.runtime_can_read).toBe(false);
        expect(row.runtime_update).toBe(false);
        expect(row.worker_can_insert).toBe(false);
        expect(row.worker_update).toBe(false);
        expect(row.rls).toBe(true);
        expect(row.force_rls).toBe(true);
        expect(row.operator_acl.some(edge => edge.startsWith("PUBLIC:"))).toBe(false);
      }
      const epoch = evidence.find(row => row.relation === "platform_schema_backfill_recovery_epochs")!;
      expect(epoch.operator_select).toBe(true);
      expect(epoch.operator_insert).toBe(true);
      expect(epoch.epoch_update_protocol).toBe(true);
      expect(epoch.epoch_update_installation).toBe(false);
      const operation = evidence.find(row => row.relation === "platform_schema_backfill_operations")!;
      expect(operation.operator_select).toBe(true);
      expect(operation.operator_insert).toBe(true);
      expect(operation.operator_acl).not.toContain(`${operator}:UPDATE:false`);
      const topology = (await admin.query<{ table_owner: string; database_create: boolean; schema_create: boolean }>(
        `SELECT pg_get_userbyid(c.relowner) AS table_owner,
          has_database_privilege($1,current_database(),'CREATE') AS database_create,
          has_schema_privilege($1,'public','CREATE') AS schema_create
         FROM pg_catalog.pg_class c WHERE c.oid='public.platform_schema_backfill_operations'::regclass`, [operator])).rows[0];
      expect(topology?.table_owner).not.toBe(operator);
      expect(topology?.database_create).toBe(false);
      expect(topology?.schema_create).toBe(false);
      const progress = evidence.find(row => row.relation === "platform_schema_backfill_progress")!;
      expect(progress.operator_select).toBe(true);
      expect(progress.progress_update_chunks).toBe(true);
      expect(progress.progress_update_identity).toBe(false);

      const columns = (await admin.query<{ relation: string; column: string; operator_insert: boolean; operator_update: boolean;
        runtime_insert: boolean; runtime_update: boolean; worker_insert: boolean; worker_update: boolean;
        operator_grantable: boolean; public_edges: string[];
      }>(
        `SELECT c.relname AS relation,a.attname AS column,
          has_column_privilege($1,c.oid,a.attnum,'INSERT') AS operator_insert,
          has_column_privilege($1,c.oid,a.attnum,'UPDATE') AS operator_update,
          has_column_privilege($2,c.oid,a.attnum,'INSERT') AS runtime_insert,
          has_column_privilege($2,c.oid,a.attnum,'UPDATE') AS runtime_update,
          has_column_privilege($3,c.oid,a.attnum,'INSERT') AS worker_insert,
          has_column_privilege($3,c.oid,a.attnum,'UPDATE') AS worker_update,
          has_column_privilege($1,c.oid,a.attnum,'INSERT WITH GRANT OPTION') OR
            has_column_privilege($1,c.oid,a.attnum,'UPDATE WITH GRANT OPTION') AS operator_grantable,
          CASE WHEN a.attacl IS NULL THEN ARRAY[]::text[] ELSE ARRAY(SELECT 'PUBLIC:'||x.privilege_type
            FROM aclexplode(a.attacl) x WHERE x.grantee=0 ORDER BY 1) END AS public_edges
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname=ANY($4::name[]) AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY c.relname,a.attnum`,
        [operator, runtime, worker, ["platform_schema_backfill_operator_enrollments", "platform_schema_backfill_recovery_epochs", "platform_schema_backfill_operations", "platform_schema_backfill_progress"]],
      )).rows;
      const allowedUpdates: Record<string, readonly string[]> = {
        platform_schema_backfill_recovery_epochs: ["epoch_id", "proof_digest", "updated_at", "protocol_state", "pending_operation_id",
          "pending_repair_operation_id", "pending_fresh_epoch", "pending_proof_digest", "pending_source_plan_digest",
          "pending_repair_plan_digest", "pending_repair_admission_digest", "pending_approval_id", "pending_transaction_id"],
        platform_schema_backfill_progress: ["chunks", "affected_total", "complete", "last_operation_id", "updated_at"],
      };
      for (const column of columns) {
        expect(column.operator_insert).toBe(column.relation !== "platform_schema_backfill_operator_enrollments");
        expect(column.operator_update).toBe(allowedUpdates[column.relation]?.includes(column.column) ?? false);
        expect(column.runtime_insert).toBe(false);
        expect(column.runtime_update).toBe(false);
        expect(column.worker_insert).toBe(false);
        expect(column.worker_update).toBe(false);
        expect(column.operator_grantable).toBe(false);
        expect(column.public_edges).toEqual([]);
      }
    } finally {
      await admin.end();
    }
  });

  it("denies ordinary runtime/worker writes and keeps inherited or SET ROLE grants inside session_user RLS", async () => {
    const { database, operator, runtime, worker, installation } = workspaces.get("fresh")!;
    const admin = await connect(database);
    const runtimeClient = await connect(database, runtime);
    const workerClient = await connect(database, worker);
    try {
      for (const client of [runtimeClient, workerClient]) {
        await expect(client.query("INSERT INTO public.platform_schema_backfill_recovery_epochs(installation_id,epoch_id,proof_digest) VALUES($1,$2,$3)",
          [installation, "00000000-0000-4000-8000-000000000301", "3".repeat(64)])).rejects.toMatchObject({ code: "42501" });
        await expect(client.query("UPDATE public.platform_schema_backfill_recovery_epochs SET proof_digest=$2 WHERE installation_id=$1", [installation, "5".repeat(64)])).rejects.toMatchObject({ code: "42501" });
        await expect(client.query("INSERT INTO public.platform_schema_backfill_operations(installation_id,operation_id) VALUES($1,$2)",
          [installation, "00000000-0000-4000-8000-000000000303"])).rejects.toMatchObject({ code: "42501" });
        await expect(client.query("UPDATE public.platform_schema_backfill_operations SET target_value='changed' WHERE installation_id=$1", [installation])).rejects.toMatchObject({ code: "42501" });
        await expect(client.query("INSERT INTO public.platform_schema_backfill_progress(installation_id,source_operation_id) VALUES($1,$2)",
          [installation, "00000000-0000-4000-8000-000000000304"])).rejects.toMatchObject({ code: "42501" });
        await expect(client.query("UPDATE public.platform_schema_backfill_progress SET chunks=1 WHERE installation_id=$1", [installation])).rejects.toMatchObject({ code: "42501" });
        await expect(client.query("UPDATE public.platform_schema_backfill_operator_enrollments SET operator_role=$2 WHERE installation_id=$1", [installation, operator])).rejects.toMatchObject({ code: "42501" });
      }

      const group = `${prefix}_inherited_group`;
      await admin.query(`ALTER ROLE ${ident(admin, worker)} INHERIT`);
      await admin.query(`CREATE ROLE ${ident(admin, group)} NOLOGIN`);
      await admin.query(`GRANT ${ident(admin, operator)} TO ${ident(admin, group)} WITH INHERIT TRUE, SET TRUE`);
      await admin.query(`GRANT ${ident(admin, group)} TO ${ident(admin, worker)} WITH INHERIT TRUE, SET TRUE`);
      const inherited = await workerClient.query("SELECT has_column_privilege(current_user,'public.platform_schema_backfill_recovery_epochs','installation_id','INSERT') AS insert_privilege");
      expect(inherited.rows[0]?.insert_privilege).toBe(true);
      expect((await workerClient.query("SELECT installation_id FROM public.platform_schema_backfill_recovery_epochs")).rowCount).toBe(0);
      await workerClient.query(`SET ROLE ${ident(workerClient, operator)}`);
      expect((await workerClient.query("SELECT installation_id FROM public.platform_schema_backfill_recovery_epochs")).rowCount).toBe(0);
      await expect(workerClient.query("INSERT INTO public.platform_schema_backfill_recovery_epochs(installation_id,epoch_id,proof_digest) VALUES($1,$2,$3)",
        [installation, "00000000-0000-4000-8000-000000000302", "4".repeat(64)])).rejects.toMatchObject({ code: "42501" });
      await workerClient.query("RESET ROLE");
      expect((await admin.query("SELECT session_user FROM pg_stat_activity WHERE usename=$1 LIMIT 1", [worker])).rowCount).toBe(1);
    } finally {
      await runtimeClient.end();
      await workerClient.end();
      await admin.end();
    }
  });

  it("preserves operation immutability and monotone progress after upgrade", async () => {
    const { database, operator, installation } = workspaces.get("upgrade")!;
    const admin = await connect(database);
    const op = await connect(database, operator);
    try {
      const operationId = "00000000-0000-4000-8000-000000000102";
      await expect(op.query("UPDATE public.platform_schema_backfill_operations SET target_value='changed' WHERE installation_id=$1", [installation]))
        .rejects.toMatchObject({ code: "42501" });
      await expect(admin.query("UPDATE public.platform_schema_backfill_operations SET target_value='changed' WHERE installation_id=$1", [installation]))
        .rejects.toMatchObject({ code: "42501" });
      await op.query("UPDATE public.platform_schema_backfill_progress SET chunks=1,affected_total=1,complete=true,last_operation_id=$2 WHERE installation_id=$1",
        [installation, operationId]);
      await expect(op.query("UPDATE public.platform_schema_backfill_progress SET chunks=0,affected_total=0,complete=false,last_operation_id=NULL WHERE installation_id=$1", [installation]))
        .rejects.toMatchObject({ code: "42501" });
      await expect(admin.query("UPDATE public.platform_schema_backfill_progress SET revision_digest=$2 WHERE installation_id=$1", [installation, "9".repeat(64)]))
        .rejects.toMatchObject({ code: "42501" });
    } finally {
      await op.end();
      await admin.end();
    }
  });

  it("rolls back unsafe transactional enrollment and its registry insert", async () => {
    const { database } = workspaces.get("fresh")!;
    const admin = await connect(database);
    const badOperator = `${prefix}_unsafe_operator`;
    const group = `${prefix}_unsafe_group`;
    const badRuntime = `${prefix}_unsafe_runtime`;
    const badInstallation = `${prefix}_unsafe_install`;
    try {
      await createRole(badOperator);
      await createRole(badRuntime);
      await admin.query(`CREATE ROLE ${ident(admin, group)} NOLOGIN`);
      await admin.query(`GRANT ${ident(admin, group)} TO ${ident(admin, badOperator)} WITH INHERIT TRUE, SET TRUE`);
      await admin.query("INSERT INTO public.platform_installations(id,application_id,environment) VALUES($1,$2,'test')", [badInstallation, prefix + "_app"]);
      await expect(admin.query("INSERT INTO public.platform_schema_registry(installation_id,application_id,environment,database_name,operator_role,runtime_role,manifest,manifest_digest) VALUES($1,$2,'test',$3,$4,$5,'{}',$6)",
        [badInstallation, prefix + "_app", database, badOperator, badRuntime, "a".repeat(64)])).rejects.toMatchObject({ code: "42501" });
      expect((await admin.query("SELECT 1 FROM public.platform_schema_registry WHERE installation_id=$1", [badInstallation])).rowCount).toBe(0);
      expect((await admin.query("SELECT 1 FROM public.platform_schema_backfill_operator_enrollments WHERE installation_id=$1", [badInstallation])).rowCount).toBe(0);
      expect((await admin.query("SELECT has_table_privilege($1,'public.platform_schema_backfill_operations','INSERT') AS allowed", [badOperator])).rows[0]?.allowed).toBe(false);
    } finally {
      await admin.end();
    }
  });
});
