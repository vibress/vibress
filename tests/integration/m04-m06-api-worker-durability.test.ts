import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Pool } from "pg";
import {
  type OutboxRepository,
  OutboxDispatcherWorker,
  PgInboxStore,
  WorkflowExecutionError,
  buildEventEnvelope,
  processInboxEvent,
  replayDeadLetter,
  runPersistedWorkflow,
} from "@vibress/events";
import {
  compileCrudContracts,
  compileResourceSchema,
  createFetchTransportAdapter,
  createSchemaManifest,
  createTypedApplicationClient,
  defineResource,
} from "@vibress/schema-engine";
import { crmScope } from "../../packages/schema-engine/src/fixtures/crm";
import {
  Queue,
  QUEUE_NAMES,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
} from "@vibress/queue";
import { BillingService } from "../../packages/domains/billing/src/application/billing-service";
import { registerPlatformCrudRoutes } from "../../apps/api/src/routes/platform-crud";
import { registerPlatformWebhookRoutes } from "../../apps/api/src/routes/platform-webhooks";

const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;

const describeDurability =
  DATABASE_URL && REDIS_URL ? describe : describe.skip;

function signWebhook(payload: string, timestampMs: number, secret: string): string {
  return createHmac("sha256", secret)
    .update(`${timestampMs}.${payload}`)
    .digest("hex");
}

function buildCrmOperations() {
  const contact = defineResource({
    ...crmScope,
    id: "contact",
    ownership: "tenant",
    fields: [
      { id: "full_name", type: "text", required: true },
      { id: "internal_notes", type: "text", required: false },
    ],
  });
  const ir = compileResourceSchema([contact], crmScope);
  const manifest = createSchemaManifest(ir);
  return compileCrudContracts(manifest, {
    ...crmScope,
    expectedManifestDigest: manifest.digest,
    exposure: [{ resourceId: "contact", fields: ["full_name", "internal_notes"] }],
  });
}

describeDurability("M04 + M06 API/Worker durability and uncertain-COMMIT reconciliation", () => {
  let pool: Pool;
  let nonOwnerPool: Pool;
  const nonOwnerRole = `vibress_a07_nopr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const installA = `inst-a-${randomUUID().slice(0, 8)}`;
  const installB = `inst-b-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${nonOwnerRole}') THEN
          CREATE ROLE ${nonOwnerRole} LOGIN PASSWORD 'nopr_secret' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public TO ${nonOwnerRole};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${nonOwnerRole};
    `);

    const parsedUrl = new URL(DATABASE_URL!);
    parsedUrl.username = nonOwnerRole;
    parsedUrl.password = "nopr_secret";
    nonOwnerPool = new Pool({ connectionString: parsedUrl.toString() });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `DELETE FROM platform_crm_records WHERE installation_id IN ($1, $2)`,
        [installA, installB],
      ).catch(() => undefined);
      await pool.query(
        `DELETE FROM platform_api_idempotency_receipts WHERE installation_id IN ($1, $2)`,
        [installA, installB],
      ).catch(() => undefined);
      await pool.query(
        `DELETE FROM platform_inbox_events WHERE installation_id IN ($1, $2)`,
        [installA, installB],
      ).catch(() => undefined);
      await pool.query(
        `DELETE FROM platform_workflow_runs WHERE installation_id IN ($1, $2)`,
        [installA, installB],
      ).catch(() => undefined);
      await pool.query(
        `DELETE FROM platform_event_dead_letters WHERE installation_id IN ($1, $2)`,
        [installA, installB],
      ).catch(() => undefined);
      await pool.query(
        `DELETE FROM platform_tenant_entitlements WHERE installation_id IN ($1, $2)`,
        [installA, installB],
      ).catch(() => undefined);
    }
    await nonOwnerPool?.end().catch(() => undefined);
    if (pool) {
      await pool.query(`DROP ROLE IF EXISTS ${nonOwnerRole}`).catch(() => undefined);
      await pool.end().catch(() => undefined);
    }
  });

  it("M04: enforces DISABLED 503 default, full CRUD, pagination, CAS, cost guardrails, and NOBYPASSRLS isolation", async () => {
    const compiled = buildCrmOperations();
    const listOp = compiled.operations.find((o) => o.action === "list")!;
    const getOp = compiled.operations.find((o) => o.action === "get")!;
    const createOp = compiled.operations.find((o) => o.action === "create")!;
    const updateOp = compiled.operations.find((o) => o.action === "update")!;
    const deleteOp = compiled.operations.find((o) => o.action === "delete")!;
    const customActionOp = {
      ...updateOp,
      operationId: "contact.archive",
      action: "custom" as const,
      customAction: "archive",
      method: "post" as const,
      path: "/generated/v1/contact/actions/archive/{id}",
      requiredPermission: "resource:contact:update",
    };

    // 1. Fail-closed DISABLED -> 503
    const disabledApp = Fastify();
    registerPlatformCrudRoutes(disabledApp, {
      pool: nonOwnerPool,
      runtimeActivation: "DISABLED",
      operations: compiled.operations,
      allowedOrigins: ["https://studio.example"],
      resolveScope: async () => ({
        installationId: installA,
        applicationId: crmScope.applicationId,
        tenantId: "tenant-a",
        principalId: "user-1",
        permissions: [
          "resource:contact:list",
          "resource:contact:get",
          "resource:contact:create",
          "resource:contact:update",
          "resource:contact:delete",
        ],
        readableFields: ["full_name"],
        writableFields: ["full_name"],
      }),
    });
    const disabledRes = await disabledApp.inject({
      method: "GET",
      url: "/api/platform/v1/contact",
      headers: { origin: "https://studio.example" },
    });
    expect(disabledRes.statusCode).toBe(503);
    await disabledApp.close();

    // 2. Active M04 runtime under NOBYPASSRLS role
    let currentTenant = "tenant-a";
    let currentPerms = [
      "resource:contact:list",
      "resource:contact:get",
      "resource:contact:create",
      "resource:contact:update",
      "resource:contact:delete",
    ];
    const emittedMutations: string[] = [];

    const activeApp = Fastify();
    registerPlatformCrudRoutes(activeApp, {
      pool: nonOwnerPool,
      runtimeActivation: "AUTHORIZED",
      operations: [...compiled.operations, customActionOp],
      allowedOrigins: ["https://studio.example"],
      rateLimitPerMinute: 25,
      statementTimeoutMs: 5000,
      resolveScope: async (req) => {
        if (req.headers["x-unauth"] === "1") return null;
        return {
          installationId: installA,
          applicationId: crmScope.applicationId,
          tenantId: currentTenant,
          principalId: "user-1",
          permissions: currentPerms,
          readableFields: ["full_name"],
          writableFields: ["full_name"],
        };
      },
      onMutation: async (ev) => {
        emittedMutations.push(`${ev.op.operationId}:${ev.recordId}:v${ev.version}`);
      },
    });
    const address = await activeApp.listen({ host: "127.0.0.1", port: 0 });

    const transport = createFetchTransportAdapter({
      baseUrl: address,
      headers: { origin: "https://studio.example" },
    });
    const client = createTypedApplicationClient({
      runtimeActivation: "AUTHORIZED",
      transport,
    });

    const created1 = (await client.invoke(createOp, {
      data: { full_name: "Ada Lovelace" },
      idempotencyKey: `create-ada-${randomUUID()}`,
    })) as { id: string; version: number; versionToken: string };
    expect(created1.version).toBe(1);

    const created2 = (await client.invoke(createOp, {
      data: { full_name: "Grace Hopper" },
      idempotencyKey: `create-grace-${randomUUID()}`,
    })) as { id: string; version: number };
    expect(created2.version).toBe(1);

    const fetched = (await client.invoke(getOp, { id: created1.id })) as {
      id: string;
      version: number;
      data: Record<string, unknown>;
    };
    expect(fetched.id).toBe(created1.id);
    expect(fetched.data.full_name).toBe("Ada Lovelace");

    const page1 = (await client.invoke(listOp, { limit: 1 })) as {
      items: Array<{ id: string }>;
      nextCursor?: string;
    };
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = (await client.invoke(listOp, {
      limit: 1,
      cursor: page1.nextCursor,
    })) as { items: Array<{ id: string }> };
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);

    const updated = (await client.invoke(updateOp, {
      id: created1.id,
      version: 1,
      data: { full_name: "Ada Byron" },
    })) as { version: number; data: Record<string, unknown> };
    expect(updated.version).toBe(2);
    expect(updated.data.full_name).toBe("Ada Byron");

    // Stale CAS update -> 409
    await expect(
      client.invoke(updateOp, {
        id: created1.id,
        version: 1,
        data: { full_name: "Stale" },
      }),
    ).rejects.toThrow(/409|conflict/i);

    // Custom action
    const archived = await activeApp.inject({
      method: "POST",
      url: `/api/platform/v1/contact/actions/archive/${created1.id}`,
      headers: {
        origin: "https://studio.example",
        "content-type": "application/json",
        "idempotency-key": `archive-${randomUUID()}`,
        "x-resource-version": "2",
      },
      payload: JSON.stringify({ full_name: "Ada Archived" }),
    });
    expect(archived.statusCode).toBe(200);
    expect(emittedMutations.some((m) => m.startsWith(`contact.archive:${created1.id}:v3`))).toBe(true);

    // Cross-tenant isolation under NOBYPASSRLS
    currentTenant = "tenant-b";
    const crossList = (await client.invoke(listOp, {})) as {
      items: Array<{ id: string }>;
    };
    expect(crossList.items).toHaveLength(0);
    await expect(client.invoke(getOp, { id: created1.id })).rejects.toThrow(/404|not found/i);

    // Switch back to tenant-a and test cost guardrails + security negatives
    currentTenant = "tenant-a";

    const unauth = await activeApp.inject({
      method: "GET",
      url: "/api/platform/v1/contact",
      headers: { origin: "https://studio.example", "x-unauth": "1" },
    });
    expect(unauth.statusCode).toBe(401);

    const badOrigin = await activeApp.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: { origin: "https://evil.example", "content-type": "application/json", "idempotency-key": "bad-orig" },
      payload: JSON.stringify({ full_name: "Evil" }),
    });
    expect([400, 403]).toContain(badOrigin.statusCode);

    const rejectedFilter = await activeApp.inject({
      method: "GET",
      url: "/api/platform/v1/contact?filter=foo",
      headers: { origin: "https://studio.example" },
    });
    expect(rejectedFilter.statusCode).toBe(400);

    const protoPoison = await activeApp.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: { origin: "https://studio.example", "content-type": "application/json", "idempotency-key": "proto-1" },
      payload: '{"full_name":"X","__proto__":{"polluted":true}}',
    });
    expect(protoPoison.statusCode).toBe(400);

    currentPerms = ["resource:contact:list"];
    const forbidden = await activeApp.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: { origin: "https://studio.example", "content-type": "application/json", "idempotency-key": "no-perm" },
      payload: JSON.stringify({ full_name: "NoPerm" }),
    });
    expect(forbidden.statusCode).toBe(403);

    currentPerms = [
      "resource:contact:list",
      "resource:contact:get",
      "resource:contact:create",
      "resource:contact:update",
      "resource:contact:delete",
    ];

    // Delete with CAS
    const deleted = (await client.invoke(deleteOp, {
      id: created2.id,
      version: 1,
    })) as { deleted: boolean };
    expect(deleted.deleted).toBe(true);

    await activeApp.close();
  });

  it("API uncertain-COMMIT reconciliation: lost COMMIT ACK returns exact response without duplicate insert; rollback retries cleanly; conflict returns 409", async () => {
    const compiled = buildCrmOperations();

    let failMode: "none" | "after-commit" | "before-commit" = "after-commit";
    const wrappedPool = {
      connect: async () => {
        const client = await nonOwnerPool.connect();
        const origQuery = client.query.bind(client);
        return {
          query: async (sqlText: unknown, params?: unknown[]) => {
            if (sqlText === "COMMIT") {
              if (failMode === "before-commit") {
                failMode = "none";
                throw new Error("synthetic pre-commit failure");
              }
              const res = await origQuery(sqlText as string, params);
              if (failMode === "after-commit") {
                failMode = "none";
                throw new Error("socket hang up after COMMIT");
              }
              return res;
            }
            return origQuery(sqlText as string, params);
          },
          release: () => client.release(),
        };
      },
    } as unknown as Pool;

    const uncertainTenant = `tenant-uncertain-${randomUUID()}`;
    const app = Fastify();
    registerPlatformCrudRoutes(app, {
      pool: wrappedPool,
      runtimeActivation: "AUTHORIZED",
      operations: compiled.operations,
      allowedOrigins: ["https://studio.example"],
      resolveScope: async () => ({
        installationId: installA,
        applicationId: crmScope.applicationId,
        tenantId: uncertainTenant,
        principalId: "user-uncertain",
        permissions: ["resource:contact:list", "resource:contact:create"],
        readableFields: ["full_name"],
        writableFields: ["full_name"],
      }),
    });

    const payload = JSON.stringify({ full_name: "Uncertain Commit" });
    const idemKey = `idem-uncertain-${randomUUID()}`;

    // 1. Lost COMMIT ACK -> server threw 500 after COMMIT succeeded
    const first = await app.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: {
        origin: "https://studio.example",
        "content-type": "application/json",
        "idempotency-key": idemKey,
      },
      payload,
    });
    expect(first.statusCode).toBe(500);

    // 2. Retry with same idempotencyKey -> reconciles from platform_api_idempotency_receipts
    const retry = await app.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: {
        origin: "https://studio.example",
        "content-type": "application/json",
        "idempotency-key": idemKey,
      },
      payload,
    });
    expect(retry.statusCode).toBe(201);
    const retryBody = retry.json() as { id: string; version: number };

    // 3. Conflicting payload with same idempotencyKey -> 409
    const conflict = await app.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: {
        origin: "https://studio.example",
        "content-type": "application/json",
        "idempotency-key": idemKey,
      },
      payload: JSON.stringify({ full_name: "Different Payload" }),
    });
    expect(conflict.statusCode).toBe(409);

    // 4. Pre-COMMIT failure -> rolls back, retry inserts exactly once
    failMode = "before-commit";
    const preIdemKey = `idem-precommit-${randomUUID()}`;
    const preCommitFail = await app.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: {
        origin: "https://studio.example",
        "content-type": "application/json",
        "idempotency-key": preIdemKey,
      },
      payload: JSON.stringify({ full_name: "Rolled Back First" }),
    });
    expect(preCommitFail.statusCode).toBe(500);

    const preCommitRetry = await app.inject({
      method: "POST",
      url: "/api/platform/v1/contact",
      headers: {
        origin: "https://studio.example",
        "content-type": "application/json",
        "idempotency-key": preIdemKey,
      },
      payload: JSON.stringify({ full_name: "Rolled Back First" }),
    });
    expect(preCommitRetry.statusCode).toBe(201);
    expect((preCommitRetry.json() as { id: string }).id).not.toBe(retryBody.id);

    const listRes = await app.inject({
      method: "GET",
      url: "/api/platform/v1/contact",
      headers: { origin: "https://studio.example" },
    });
    expect((listRes.json() as { items: unknown[] }).items).toHaveLength(2);
    await app.close();
  });

  it("M06 Worker: outbox lost markPublished COMMIT + BullMQ jobId dedupe, recovery fence, PgInboxStore crash/retry, poison quarantine, bounded DLQ replay, workflow lease fencing", async () => {
    // 1. Outbox lost markPublished COMMIT + BullMQ deterministic jobId + recovery fence
    const queue = new Queue(QUEUE_NAMES.SEARCH, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });
    const jobId = `outbox-uncertain-${randomUUID()}`;
    const storedRows = [
      {
        id: jobId,
        eventType: "m03.resource.created",
        payload: buildEventEnvelope("m03.resource.created", {
          installationId: installA,
          applicationId: "crm",
          tenantId: "tenant-a",
          resourceId: "contact",
          recordId: "rec-1",
          code: "ADA",
          versionToken: "v1",
        }),
        status: "delivering" as const,
        attempts: 0,
        lastError: null,
        availableAfter: null,
        publishedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    let claimedRound = 0;
    let markPublishedCalls = 0;
    let fenceActive = true;
    const deliveredJobs: string[] = [];

    const repo: OutboxRepository = {
      insert: async () => undefined,
      claimReady: async () => {
        claimedRound += 1;
        return claimedRound <= 2 ? storedRows : [];
      },
      markPublished: async () => {
        markPublishedCalls += 1;
        if (markPublishedCalls === 1) {
          throw new Error("lost markPublished COMMIT ACK");
        }
      },
      markFailed: async () => undefined,
      reclaimStaleClaims: async () => 0,
      listQuarantined: async () => [],
      requeueQuarantined: async () => null,
      purge: async () => undefined,
    };

    const dispatcher = new OutboxDispatcherWorker(
      repo,
      {
        deliver: async (row) => {
          await queue.add("index", { recordId: row.id }, { jobId: row.id });
          deliveredJobs.push(row.id);
        },
      },
      {
        assertWorkerFence: async () => {
          if (!fenceActive) {
            throw new Error("WORKER_FENCE_REVOKED");
          }
        },
      },
    );

    // Fence active -> round 1 markPublished throws, round 2 re-delivers with same BullMQ jobId and succeeds
    await dispatcher.runDispatchCycle();
    expect(deliveredJobs).toEqual([jobId, jobId]);
    expect(markPublishedCalls).toBe(2);
    const queuedJob = await queue.getJob(jobId);
    expect(queuedJob?.id).toBe(jobId);

    // Fence revoked -> fails closed before claiming
    fenceActive = false;
    await expect(dispatcher.runDispatchCycle()).rejects.toThrow(/WORKER_FENCE_REVOKED/);
    await queue.remove(jobId).catch(() => undefined);
    await queue.close();

    // 2. PgInboxStore mid-handler crash -> retry succeeds -> duplicate ignored
    const inbox = new PgInboxStore(nonOwnerPool, { maxAttempts: 3 });
    const crashEvt = {
      installationId: installA,
      applicationId: "crm",
      tenantId: "tenant-a",
      eventId: `crash-evt-${randomUUID()}`,
      schemaVersion: 1,
    };
    await expect(
      processInboxEvent(inbox, installA, crashEvt, [1], async () => {
        throw new Error("transient worker crash");
      }),
    ).rejects.toThrow(/transient worker crash/);

    const retried = await processInboxEvent(
      inbox,
      installA,
      crashEvt,
      [1],
      async () => "recovered",
    );
    expect(retried).toEqual({ status: "processed", result: "recovered" });

    const dup = await processInboxEvent(inbox, installA, crashEvt, [1], async () => "never");
    expect(dup).toEqual({ status: "duplicate" });

    // 3. Poison schema version quarantine + bounded DLQ replay
    const poisonEvt = {
      installationId: installA,
      applicationId: "crm",
      tenantId: "tenant-a",
      eventId: `poison-evt-${randomUUID()}`,
      schemaVersion: 99,
    };
    await expect(
      processInboxEvent(inbox, installA, poisonEvt, [1], async () => "never"),
    ).rejects.toThrow(/unsupported event schema version/);

    const dlqReplay1 = await replayDeadLetter(
      nonOwnerPool,
      { installationId: installA, applicationId: "crm", tenantId: "tenant-a" },
      { sourceKind: "inbox", eventId: poisonEvt.eventId, replayedBy: "ops-1", maxReplays: 1 },
    );
    expect(dlqReplay1.replayCount).toBe(1);

    await expect(
      replayDeadLetter(
        nonOwnerPool,
        { installationId: installA, applicationId: "crm", tenantId: "tenant-a" },
        { sourceKind: "inbox", eventId: poisonEvt.eventId, replayedBy: "ops-1", maxReplays: 1 },
      ),
    ).rejects.toThrow(/exceeded max replays/);

    // 4. Workflow lease fencing + compensation replay
    const wfRunId = `wf-${randomUUID()}`;
    const compensated = await runPersistedWorkflow(
      nonOwnerPool,
      {
        runId: wfRunId,
        installationId: installA,
        applicationId: "crm",
        tenantId: "tenant-a",
        workflowName: "provision",
      },
      { step1: false },
      [
        {
          id: "s1",
          run: async () => ({ step1: true }),
          compensate: async () => undefined,
        },
        {
          id: "s2",
          run: async () => {
            throw new Error("boom");
          },
        },
      ],
      { leaseOwner: "worker-1" },
    );
    expect(compensated.status).toBe("compensated");

    // Stale expectedFenceEpoch -> WORKFLOW_FENCE_LOST
    await expect(
      runPersistedWorkflow(
        nonOwnerPool,
        {
          runId: wfRunId,
          installationId: installA,
          applicationId: "crm",
          tenantId: "tenant-a",
          workflowName: "provision",
        },
        { step1: false },
        [{ id: "s1", run: async () => ({ step1: true }) }],
        { leaseOwner: "worker-2", expectedFenceEpoch: 999 },
      ),
    ).rejects.toBeInstanceOf(WorkflowExecutionError);

    // Replay after compensation re-runs s1 cleanly
    let s1ReplayRuns = 0;
    const replayed = await runPersistedWorkflow(
      nonOwnerPool,
      {
        runId: wfRunId,
        installationId: installA,
        applicationId: "crm",
        tenantId: "tenant-a",
        workflowName: "provision",
      },
      { step1: false },
      [
        {
          id: "s1",
          run: async () => {
            s1ReplayRuns += 1;
            return { step1: true };
          },
        },
        { id: "s2", run: async (s) => s },
      ],
      { leaseOwner: "worker-2" },
    );
    expect(replayed.status).toBe("completed");
    expect(s1ReplayRuns).toBe(1);

    // 5. Cross-installation RLS check under NOBYPASSRLS: installB sees 0 dead letters from installA
    const client = await nonOwnerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `SELECT set_config('vibress.installation_id', $1, true),
                set_config('vibress.application_id', $2, true),
                set_config('vibress.tenant_id', $3, true)`,
        [installB, "crm", "tenant-a"],
      );
      const crossDlq = await client.query(
        `SELECT event_id FROM platform_event_dead_letters WHERE event_id = $1`,
        [poisonEvt.eventId],
      );
      expect(crossDlq.rows).toHaveLength(0);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  it("M06 Webhooks & Entitlements: enforces HMAC, replay window, idempotent quota charging, and BillingService retry completion", async () => {
    const secret = "whsec_a07_test_secret";
    const client = await nonOwnerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `SELECT set_config('vibress.installation_id', $1, true),
                set_config('vibress.application_id', $2, true),
                set_config('vibress.tenant_id', $3, true)`,
        [installA, "crm", "tenant-quota"],
      );
      await client.query(
        `INSERT INTO platform_tenant_entitlements
           (installation_id, application_id, tenant_id, metric, limit_value, used_value)
         VALUES ($1, $2, $3, 'api_calls', 2, 0)
         ON CONFLICT (installation_id, application_id, tenant_id, metric)
         DO UPDATE SET limit_value = 2, used_value = 0`,
        [installA, "crm", "tenant-quota"],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const fixedNow = 1_765_000_000_000;
    const app = Fastify();
    registerPlatformWebhookRoutes(app, {
      pool: nonOwnerPool,
      resolveSecret: async () => secret,
      nowMs: () => fixedNow,
    });

    const url = `/api/webhooks/v1/platform/${installA}/crm/tenant-quota`;
    const body1 = JSON.stringify({
      eventId: `wh-${randomUUID()}`,
      schemaVersion: 1,
      metric: "api_calls",
      requestedQuota: 2,
    });
    const sig1 = signWebhook(body1, fixedNow, secret);

    // 1. Forged signature -> 401
    const forged = await app.inject({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        "x-vibress-signature": "00".repeat(32),
        "x-vibress-timestamp": String(fixedNow),
      },
      payload: body1,
    });
    expect(forged.statusCode).toBe(401);

    // 2. Expired timestamp -> 401
    const expired = await app.inject({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        "x-vibress-signature": signWebhook(body1, fixedNow - 600_000, secret),
        "x-vibress-timestamp": String(fixedNow - 600_000),
      },
      payload: body1,
    });
    expect(expired.statusCode).toBe(401);

    // 3. Valid webhook consumes 2/2 quota
    const ok = await app.inject({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        "x-vibress-signature": sig1,
        "x-vibress-timestamp": String(fixedNow),
      },
      payload: body1,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "processed" });

    // 4. Duplicate delivery returns duplicate without exceeding quota
    const dup = await app.inject({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        "x-vibress-signature": sig1,
        "x-vibress-timestamp": String(fixedNow),
      },
      payload: body1,
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toMatchObject({ status: "duplicate" });

    // 5. New event exceeding quota -> 429 ENTITLEMENT_EXCEEDED
    const body2 = JSON.stringify({
      eventId: `wh-${randomUUID()}`,
      schemaVersion: 1,
      metric: "api_calls",
      requestedQuota: 1,
    });
    const exceeded = await app.inject({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        "x-vibress-signature": signWebhook(body2, fixedNow, secret),
        "x-vibress-timestamp": String(fixedNow),
      },
      payload: body2,
    });
    expect(exceeded.statusCode).toBe(429);
    await app.close();

    // 6. BillingService.handleWebhook marks retried failed event as processed
    let markedProcessedId: string | null = null;
    const billingService = new BillingService({
      provider: {
        name: "stripe",
        verifyWebhookSignature: () => true,
        parseWebhookEvent: async () => ({
          id: "evt_retry_1",
          type: "unknown.noop",
          created: 1,
          data: {},
        }),
      } as never,
      webhookEventRepo: {
        findByProviderEventId: async () => ({
          id: "rec_1",
          provider: "stripe",
          providerEventId: "evt_retry_1",
          eventType: "unknown.noop",
          status: "failed",
          attemptCount: 1,
          lastError: "transient",
          payloadHash: "abc",
          receivedAt: new Date(),
          processedAt: null,
        }),
        markProcessed: async (id: string) => {
          markedProcessedId = id;
        },
        markFailed: async () => undefined,
        create: async () => {
          throw new Error("should not create");
        },
        listPending: async () => [],
      },
      subscriptionRepo: {} as never,
      customerRepo: {} as never,
      planRepo: {} as never,
      billingEventRepo: {
        record: async () => undefined,
      } as never,
      userLookup: {} as never,
      auditLog: async () => undefined,
    });

    const retryResult = await billingService.handleWebhook(
      "stripe",
      Buffer.from("{}"),
      "sig",
    );
    expect(retryResult).toEqual({ processed: true, status: 200 });
    expect(markedProcessedId).toBe("rec_1");
  });
});
