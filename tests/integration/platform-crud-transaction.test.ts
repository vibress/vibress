// @vitest-environment node
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { compileCrudContracts, compileResourceSchema, createSchemaManifest, defineResource } from "@vibress/schema-engine";
import { registerPlatformCrudRoutes } from "../../apps/api/src/routes/platform-crud";
import { crmScope } from "../../packages/schema-engine/src/fixtures/crm";

const role = `crud_tx_${randomUUID().replaceAll("-", "")}`;
const password = randomUUID();
const ownRow = randomUUID();
const otherRow = randomUUID();
const tenant = `tenant-${randomUUID()}`;
let owner: Pool;
let runtimeUrl: URL;
const resource = defineResource({ ...crmScope, id: "contact", ownership: "tenant", fields: [{ id: "full_name", type: "text", required: true }] });
const manifest = createSchemaManifest(compileResourceSchema([resource], crmScope));
const { operations } = compileCrudContracts(manifest, {
  ...crmScope, expectedManifestDigest: manifest.digest, exposure: [{ resourceId: "contact", fields: ["full_name"] }],
});

beforeAll(async () => {
  runtimeUrl = new URL(process.env.DATABASE_URL!);
  owner = new Pool({ connectionString: runtimeUrl.href });
  expect(Number((await owner.query("SHOW server_version_num")).rows[0].server_version_num)).toBeGreaterThanOrEqual(160000);
  await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
  await owner.query(`GRANT SELECT ON platform_crm_records TO ${role}`);
  await owner.query(`INSERT INTO platform_crm_records (id, application_id, tenant_id, resource_id, data_json)
    VALUES ($1,$2,$3,'contact','{"full_name":"Scope A"}'), ($4,$2,$5,'contact','{"full_name":"Scope B"}')`,
    [ownRow, crmScope.applicationId, tenant, otherRow, `${tenant}-other`]);
  runtimeUrl.username = role;
  runtimeUrl.password = password;
});

afterAll(async () => {
  if (!owner) return;
  try {
    await owner.query("DELETE FROM platform_crm_records WHERE id IN ($1,$2)", [ownRow, otherRow]);
    if ((await owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount) {
      await owner.query(`REVOKE SELECT ON platform_crm_records FROM ${role}`);
      await owner.query(`DROP ROLE ${role}`);
    }
  } finally {
    await owner.end();
  }
});

async function inspectSession(pool: Pool) {
  const { rows: [row] } = await pool.query(`SELECT pg_backend_pid() AS pid,
    NULLIF(current_setting('vibress.application_id', true), '') AS application,
    NULLIF(current_setting('vibress.tenant_id', true), '') AS tenant,
    (SELECT COUNT(*)::integer FROM platform_crm_records) AS visible,
    (SELECT NOT rolsuper AND NOT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS nonprivileged`);
  expect(row).toMatchObject({ application: null, tenant: null, visible: 0, nonprivileged: true });
  return Number(row.pid);
}

it.each(["server-cancel", "rollback-timeout"] as const)("settles scoped CRUD on real PostgreSQL: %s", async (fault) => {
  const pool = new Pool({ connectionString: runtimeUrl.href, max: 1, query_timeout: fault === "rollback-timeout" ? 1200 : 5000 });
  const lock = await owner.connect();
  const app = Fastify();
  let response: ReturnType<typeof app.inject> | undefined;
  let originalMessage: string | undefined;
  app.setErrorHandler((error, _req, reply) => {
    originalMessage = error instanceof Error ? error.message : undefined;
    return reply.code(500).send({ error: "INTERNAL_ERROR" });
  });
  registerPlatformCrudRoutes(app, {
    pool, runtimeActivation: "AUTHORIZED", operations, allowedOrigins: [],
    resolveScope: async () => ({ ...crmScope, tenantId: tenant, principalId: "fixture-user", permissions: ["resource:contact:list"] }),
  });
  try {
    const before = await inspectSession(pool);
    const removed: unknown[] = [];
    pool.on("remove", (client) => removed.push(client));
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE platform_crm_records IN ACCESS EXCLUSIVE MODE");
    response = app.inject({ url: "/api/platform/v1/contact" });
    await expect.poll(async () => (await owner.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [before])).rows[0]?.wait_event_type,
      { timeout: 1000, interval: 15 }).toBe("Lock");
    if (fault === "server-cancel") {
      expect((await owner.query("SELECT pg_cancel_backend($1) AS cancelled", [before])).rows[0].cancelled).toBe(true);
    }
    const failed = await response;
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: "INTERNAL_ERROR" });
    expect(originalMessage).toMatch(fault === "server-cancel" ? /canceling statement/ : /Query read timeout/);
    await lock.query("ROLLBACK");
    const after = await inspectSession(pool);
    if (fault === "rollback-timeout") {
      expect(after).not.toBe(before);
      await expect.poll(() => removed.length).toBe(1);
    } else {
      expect(after).toBe(before);
      expect(removed).toHaveLength(0);
    }
    const recovered = await app.inject({ url: "/api/platform/v1/contact" });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ items: [{ id: ownRow, version: 1, data: { full_name: "Scope A" } }] });
    expect(await inspectSession(pool)).toBe(after);
  } finally {
    try { await lock.query("ROLLBACK"); } finally { lock.release(); }
    if (response) await response;
    await app.close();
    await pool.end();
  }
}, 12000);
