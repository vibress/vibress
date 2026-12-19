import { afterEach, describe, expect, it } from "vitest";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  type ApplicationId,
  type PrincipalId,
  type TenantId,
} from "@vibress/platform-kernel";
import {
  PolicyEngine,
  verifyWorkerEnvelope,
  type MembershipRecord,
  type ScopedTransaction,
  type TenantUnitOfWorkRunner,
  type VerifiedScope,
} from "@vibress/tenancy";
import type { PlatformMembershipResolver } from "@vibress/database";
import {
  createReferenceActionWorkerEnvelope,
  createReferenceApplication,
  PLATFORM_ACTION_REQUESTED_EVENT,
  REFERENCE_APPLICATION_ID,
  REFERENCE_PERMISSIONS,
  type ReferenceCustomer,
  type ReferenceEmittedOutboxEvent,
} from "./application";
import { createReferenceServer, type ReferenceServer } from "./server";
import { ReferenceTokenDirectory } from "./token-directory";

interface StoredCustomerRow {
  id: string;
  application_id: string;
  tenant_id: string;
  name: string;
  email: string | null;
  created_at: number;
}

interface StoredOutboxRow {
  id: string;
  event_type: string;
  payload: unknown;
  status: string;
  attempts: number;
  tenant_id: string;
}

class InMemoryTenantCrmStore {
  readonly customers = new Map<string, StoredCustomerRow>();
  readonly outbox = new Map<string, StoredOutboxRow>();
  #seq = 0;

  createUnitOfWork(): TenantUnitOfWorkRunner {
    return {
      run: async <T>(
        scope: VerifiedScope,
        fn: (transaction: ScopedTransaction) => Promise<T>,
      ): Promise<T> => {
        const transaction: ScopedTransaction = {
          scope,
          markRollbackOnly: () => undefined,
          query: async <TRow = unknown>(
            sql: string,
            parameters: readonly unknown[] = [],
          ): Promise<{ rows: TRow[]; rowCount: number | null }> => {
            const normalized = sql.replace(/\s+/g, " ").trim();

            if (normalized.startsWith("SELECT id, name, email FROM platform_crm_customers")) {
              const rows = [...this.customers.values()]
                .filter(
                  (row) =>
                    row.application_id === scope.applicationId &&
                    row.tenant_id === scope.tenantId,
                )
                .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
                .map(({ id, name, email }) => ({ id, name, email })) as TRow[];
              return { rows, rowCount: rows.length };
            }

            if (normalized.startsWith("INSERT INTO platform_crm_customers")) {
              const [id, applicationId, tenantId, name, email] = parameters as [
                string,
                string,
                string,
                string,
                string | null,
              ];
              if (applicationId !== scope.applicationId || tenantId !== scope.tenantId) {
                throw new Error("RLS violation: insert outside active tenant scope");
              }
              const row: StoredCustomerRow = {
                id,
                application_id: applicationId,
                tenant_id: tenantId,
                name,
                email,
                created_at: ++this.#seq,
              };
              this.customers.set(id, row);
              return {
                rows: [{ id: row.id, name: row.name, email: row.email }] as TRow[],
                rowCount: 1,
              };
            }

            if (
              normalized.startsWith("UPDATE platform_crm_customers SET name = CASE")
            ) {
              const [id, applicationId, tenantId] = parameters as [
                string,
                string,
                string,
              ];
              const existing = this.customers.get(id);
              if (
                !existing ||
                existing.application_id !== scope.applicationId ||
                existing.tenant_id !== scope.tenantId ||
                existing.application_id !== applicationId ||
                existing.tenant_id !== tenantId
              ) {
                return { rows: [], rowCount: 0 };
              }
              existing.name = existing.name.startsWith("[ARCHIVED] ")
                ? existing.name
                : `[ARCHIVED] ${existing.name}`;
              return {
                rows: [
                  { id: existing.id, name: existing.name, email: existing.email },
                ] as TRow[],
                rowCount: 1,
              };
            }

            if (normalized.startsWith("UPDATE platform_crm_customers SET")) {
              const setClause = normalized
                .slice("UPDATE platform_crm_customers SET ".length)
                .split(" WHERE ")[0]!;
              const assignments = setClause.split(",").map((part) => part.trim());
              const id = parameters[parameters.length - 3] as string;
              const applicationId = parameters[parameters.length - 2] as string;
              const tenantId = parameters[parameters.length - 1] as string;
              const existing = this.customers.get(id);
              if (
                !existing ||
                existing.application_id !== scope.applicationId ||
                existing.tenant_id !== scope.tenantId ||
                existing.application_id !== applicationId ||
                existing.tenant_id !== tenantId
              ) {
                return { rows: [], rowCount: 0 };
              }
              let idx = 0;
              for (const assignment of assignments) {
                if (assignment.startsWith("name =")) {
                  existing.name = parameters[idx] as string;
                } else if (assignment.startsWith("email =")) {
                  existing.email = parameters[idx] as string | null;
                }
                idx += 1;
              }
              return {
                rows: [
                  { id: existing.id, name: existing.name, email: existing.email },
                ] as TRow[],
                rowCount: 1,
              };
            }

            if (normalized.startsWith("DELETE FROM platform_crm_customers")) {
              const [id, applicationId, tenantId] = parameters as [
                string,
                string,
                string,
              ];
              const existing = this.customers.get(id);
              if (
                !existing ||
                existing.application_id !== scope.applicationId ||
                existing.tenant_id !== scope.tenantId ||
                existing.application_id !== applicationId ||
                existing.tenant_id !== tenantId
              ) {
                return { rows: [], rowCount: 0 };
              }
              this.customers.delete(id);
              return {
                rows: [
                  { id: existing.id, name: existing.name, email: existing.email },
                ] as TRow[],
                rowCount: 1,
              };
            }

            if (normalized.startsWith("INSERT INTO outbox_events")) {
              const [id, eventType, payloadJson] = parameters as [
                string,
                string,
                string,
              ];
              if (!this.outbox.has(id)) {
                this.outbox.set(id, {
                  id,
                  event_type: eventType,
                  payload: JSON.parse(payloadJson),
                  status: "pending",
                  attempts: 0,
                  tenant_id: scope.tenantId,
                });
                return { rows: [], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            }

            throw new Error(`Unexpected SQL query in test store: ${normalized}`);
          },
        };
        return fn(transaction);
      },
    };
  }
}

const APP_ID = asApplicationId(REFERENCE_APPLICATION_ID);
const INSTALLATION_ID = asInstallationId("ref-install-1");
const TENANT_A = asTenantId("tenant-a");
const TENANT_B = asTenantId("tenant-b");

const ALL_CRM_PERMISSIONS = Object.values(REFERENCE_PERMISSIONS);

function createTestHarness() {
  const store = new InMemoryTenantCrmStore();
  const memberships = new Map<string, MembershipRecord>();

  const addMembership = (
    principalId: PrincipalId,
    tenantId: TenantId,
    roles: readonly string[],
    permissions: readonly string[],
  ) => {
    memberships.set(`${APP_ID}:${tenantId}:${principalId}`, {
      principalId,
      applicationId: APP_ID,
      tenantId,
      active: true,
      roles,
      permissions,
    });
  };

  const staffA = asPrincipalId("staff-a");
  const staffALimited = asPrincipalId("staff-a-limited");
  const memberA = asPrincipalId("member-a");
  const staffB = asPrincipalId("staff-b");

  addMembership(staffA, TENANT_A, ["staff"], ALL_CRM_PERMISSIONS);
  addMembership(staffALimited, TENANT_A, ["staff"], [REFERENCE_PERMISSIONS.createCustomer]);
  addMembership(memberA, TENANT_A, ["member"], [REFERENCE_PERMISSIONS.readCustomers]);
  addMembership(staffB, TENANT_B, ["staff"], ALL_CRM_PERMISSIONS);

  const tokens = ReferenceTokenDirectory.fromJson(
    APP_ID,
    JSON.stringify({
      "tok-staff-a": {
        id: staffA,
        kind: "staff",
        tenantIds: [TENANT_A],
        roles: ["staff"],
        permissions: ALL_CRM_PERMISSIONS,
      },
      "tok-staff-a-limited": {
        id: staffALimited,
        kind: "staff",
        tenantIds: [TENANT_A],
        roles: ["staff"],
        permissions: [REFERENCE_PERMISSIONS.createCustomer],
      },
      "tok-member-a": {
        id: memberA,
        kind: "end_user",
        tenantIds: [TENANT_A],
        roles: ["member"],
        permissions: [REFERENCE_PERMISSIONS.readCustomers],
      },
      "tok-staff-b": {
        id: staffB,
        kind: "staff",
        tenantIds: [TENANT_B],
        roles: ["staff"],
        permissions: ALL_CRM_PERMISSIONS,
      },
    }),
  );

  const membershipResolver = {
    async resolve(
      principalId: PrincipalId,
      applicationId: ApplicationId,
      tenantId: TenantId,
    ): Promise<MembershipRecord | null> {
      return memberships.get(`${applicationId}:${tenantId}:${principalId}`) ?? null;
    },
  } as unknown as PlatformMembershipResolver;

  const policy = new PolicyEngine(
    ALL_CRM_PERMISSIONS.map((action, index) => ({
      id: `allow-${index}`,
      action,
      effect: "allow" as const,
    })),
  );

  return { store, tokens, membershipResolver, policy };
}

describe("M07-E10: Standalone Reference CRM Application", () => {
  const servers: ReferenceServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) await server.app.close();
    }
  });

  async function bootServer() {
    const harness = createTestHarness();
    const server = await createReferenceServer({
      application: createReferenceApplication(),
      installationId: INSTALLATION_ID,
      membershipResolver: harness.membershipResolver,
      unitOfWork: harness.store.createUnitOfWork(),
      tokens: harness.tokens,
      policy: harness.policy,
      policyVersion: "reference-crm-test-1.0.0",
    });
    servers.push(server);
    return { server, store: harness.store };
  }

  it("preserves health, createCustomer, and listCustomers contracts", async () => {
    const { server } = await bootServer();

    const health = await server.app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok", application: REFERENCE_APPLICATION_ID });

    const created = await server.app.inject({
      method: "POST",
      url: "/crm/customers",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Ada Lovelace", email: "ada@example.com" },
    });
    expect(created.statusCode).toBe(200);
    const customer = created.json() as ReferenceCustomer;
    expect(customer.name).toBe("Ada Lovelace");
    expect(customer.email).toBe("ada@example.com");

    const listed = await server.app.inject({
      method: "GET",
      url: "/crm/customers",
      headers: {
        authorization: "Bearer tok-member-a",
        "x-tenant-id": TENANT_A,
      },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ customers: [customer] });
  });

  it("supports authenticated tenant-scoped updateCustomer (PATCH and PUT) and deleteCustomer", async () => {
    const { server } = await bootServer();

    const created = await server.app.inject({
      method: "POST",
      url: "/crm/customers",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Grace Hopper", email: "grace@example.com" },
    });
    const customer = created.json() as ReferenceCustomer;

    const patched = await server.app.inject({
      method: "PATCH",
      url: `/crm/customers/${customer.id}`,
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Rear Admiral Grace Hopper" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({
      id: customer.id,
      name: "Rear Admiral Grace Hopper",
      email: "grace@example.com",
    });

    const putRes = await server.app.inject({
      method: "PUT",
      url: `/crm/customers/${customer.id}`,
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Grace M. Hopper", email: null },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json()).toEqual({
      id: customer.id,
      name: "Grace M. Hopper",
      email: null,
    });

    const deleted = await server.app.inject({
      method: "DELETE",
      url: `/crm/customers/${customer.id}`,
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({
      deleted: true,
      customer: {
        id: customer.id,
        name: "Grace M. Hopper",
        email: null,
      },
    });

    const deletedAgain = await server.app.inject({
      method: "DELETE",
      url: `/crm/customers/${customer.id}`,
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
    });
    expect(deletedAgain.statusCode).toBe(404);
    expect(deletedAgain.json()).toMatchObject({
      error: { code: "customer_not_found" },
    });
  });

  it("executes archiveCustomer, updates state, and emits a durable outbox + PlatformActionWorker-compatible envelope", async () => {
    const { server, store } = await bootServer();

    const created = await server.app.inject({
      method: "POST",
      url: "/crm/customers",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Alan Turing", email: "alan@example.com" },
    });
    const customer = created.json() as ReferenceCustomer;

    const archived = await server.app.inject({
      method: "POST",
      url: `/crm/customers/${customer.id}/archive`,
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { reason: "account closed", idempotencyKey: "req-42" },
    });
    expect(archived.statusCode).toBe(200);
    const body = archived.json() as {
      customer: ReferenceCustomer;
      archived: boolean;
      reason: string | null;
      outboxEvent: ReferenceEmittedOutboxEvent;
    };
    expect(body.archived).toBe(true);
    expect(body.reason).toBe("account closed");
    expect(body.customer.name).toBe("[ARCHIVED] Alan Turing");
    expect(body.outboxEvent.id).toBe(
      `archive:${APP_ID}:${TENANT_A}:${customer.id}:req-42`,
    );
    expect(body.outboxEvent.eventType).toBe(PLATFORM_ACTION_REQUESTED_EVENT);

    // Durable outbox row written in the same tenant transaction
    expect(store.outbox.size).toBe(1);
    const outboxRow = store.outbox.get(body.outboxEvent.id);
    expect(outboxRow).toBeDefined();
    expect(outboxRow?.tenant_id).toBe(TENANT_A);
    expect(outboxRow?.event_type).toBe(PLATFORM_ACTION_REQUESTED_EVENT);

    // Envelope matches @vibress/events EventEnvelope<PlatformActionRequestedEventPayload> v1 contract
    const envelope = outboxRow?.payload as {
      version: number;
      eventType: string;
      payload: Record<string, unknown>;
    };
    expect(envelope.version).toBe(1);
    expect(envelope.eventType).toBe(PLATFORM_ACTION_REQUESTED_EVENT);
    expect(envelope.payload).toEqual({
      applicationId: APP_ID,
      installationId: INSTALLATION_ID,
      tenantId: TENANT_A,
      actionId: "archiveCustomer",
      resourceId: "platform_crm_customers",
      recordId: customer.id,
      principalId: "staff-a",
    });

    // Compatible with PlatformActionWorker / verifyWorkerEnvelope
    const now = Date.now();
    const workerEnvelope = createReferenceActionWorkerEnvelope(body.outboxEvent, {
      secret: "test-installation-signing-secret",
      issuedAt: now,
    });
    const verified = verifyWorkerEnvelope(workerEnvelope, {
      secret: "test-installation-signing-secret",
      expectedApplicationId: APP_ID,
      expectedInstallationId: INSTALLATION_ID,
      now,
    });
    expect(verified.tenantId).toBe(TENANT_A);
    expect(verified.jobType).toBe(`${APP_ID}.archiveCustomer`);
    expect(verified.nonce).toBe(body.outboxEvent.id);

    // Replaying archiveCustomer with the same idempotencyKey stays idempotent
    const replay = await server.app.inject({
      method: "POST",
      url: `/crm/customers/${customer.id}/archive`,
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { reason: "account closed", idempotencyKey: "req-42" },
    });
    expect(replay.statusCode).toBe(200);
    expect(
      (replay.json() as { customer: ReferenceCustomer }).customer.name,
    ).toBe("[ARCHIVED] Alan Turing");
    expect(store.outbox.size).toBe(1);
  });

  it("rejects unauthenticated, wrong-role, and unauthorized requests with 401/403", async () => {
    const { server, store } = await bootServer();

    for (const req of [
      { method: "PATCH" as const, url: "/crm/customers/cust-1", payload: { name: "X" } },
      { method: "PUT" as const, url: "/crm/customers/cust-1", payload: { name: "X" } },
      { method: "DELETE" as const, url: "/crm/customers/cust-1" },
      { method: "POST" as const, url: "/crm/customers/cust-1/archive", payload: {} },
    ]) {
      const unauth = await server.app.inject({
        ...req,
        headers: { "x-tenant-id": TENANT_A },
      });
      expect(unauth.statusCode).toBe(401);

      const wrongKind = await server.app.inject({
        ...req,
        headers: {
          authorization: "Bearer tok-member-a",
          "x-tenant-id": TENANT_A,
        },
      });
      expect(wrongKind.statusCode).toBe(403);

      const missingPerm = await server.app.inject({
        ...req,
        headers: {
          authorization: "Bearer tok-staff-a-limited",
          "x-tenant-id": TENANT_A,
        },
      });
      expect(missingPerm.statusCode).toBe(403);
    }

    expect(store.outbox.size).toBe(0);
  });

  it("enforces strict cross-tenant isolation on update, delete, and archive", async () => {
    const { server, store } = await bootServer();

    const created = await server.app.inject({
      method: "POST",
      url: "/crm/customers",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Tenant A Secret", email: "secret@tenanta.test" },
    });
    const customerA = created.json() as ReferenceCustomer;

    // Tenant B staff spoofing Tenant A header is rejected with 403
    const spoofed = await server.app.inject({
      method: "PATCH",
      url: `/crm/customers/${customerA.id}`,
      headers: {
        authorization: "Bearer tok-staff-b",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Hijacked" },
    });
    expect(spoofed.statusCode).toBe(403);

    // Tenant B staff acting in Tenant B targeting Tenant A's customer ID gets 404
    const crossUpdate = await server.app.inject({
      method: "PATCH",
      url: `/crm/customers/${customerA.id}`,
      headers: {
        authorization: "Bearer tok-staff-b",
        "x-tenant-id": TENANT_B,
      },
      payload: { name: "Hijacked" },
    });
    expect(crossUpdate.statusCode).toBe(404);

    const crossDelete = await server.app.inject({
      method: "DELETE",
      url: `/crm/customers/${customerA.id}`,
      headers: {
        authorization: "Bearer tok-staff-b",
        "x-tenant-id": TENANT_B,
      },
    });
    expect(crossDelete.statusCode).toBe(404);

    const crossArchive = await server.app.inject({
      method: "POST",
      url: `/crm/customers/${customerA.id}/archive`,
      headers: {
        authorization: "Bearer tok-staff-b",
        "x-tenant-id": TENANT_B,
      },
      payload: { reason: "cross-tenant attempt" },
    });
    expect(crossArchive.statusCode).toBe(404);
    expect(store.outbox.size).toBe(0);

    // Tenant A's customer remains completely intact
    const stored = store.customers.get(customerA.id);
    expect(stored?.name).toBe("Tenant A Secret");
    expect(stored?.email).toBe("secret@tenanta.test");
  });

  it("rejects invalid payloads and invalid customer IDs with 400", async () => {
    const { server, store } = await bootServer();

    const emptyPatch = await server.app.inject({
      method: "PATCH",
      url: "/crm/customers/cust-1",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: {},
    });
    expect(emptyPatch.statusCode).toBe(400);

    const badEmailPatch = await server.app.inject({
      method: "PATCH",
      url: "/crm/customers/cust-1",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { email: "not-an-email" },
    });
    expect(badEmailPatch.statusCode).toBe(400);

    const badIdPatch = await server.app.inject({
      method: "PATCH",
      url: "/crm/customers/bad!id",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { name: "Valid Name" },
    });
    expect(badIdPatch.statusCode).toBe(400);
    expect(badIdPatch.json()).toMatchObject({
      error: { code: "invalid_customer_id" },
    });

    const badArchiveReason = await server.app.inject({
      method: "POST",
      url: "/crm/customers/cust-1/archive",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { reason: "   " },
    });
    expect(badArchiveReason.statusCode).toBe(400);

    const badArchiveId = await server.app.inject({
      method: "POST",
      url: "/crm/customers/bad!id/archive",
      headers: {
        authorization: "Bearer tok-staff-a",
        "x-tenant-id": TENANT_A,
      },
      payload: { reason: "valid reason" },
    });
    expect(badArchiveId.statusCode).toBe(400);
    expect(store.outbox.size).toBe(0);
  });
});
