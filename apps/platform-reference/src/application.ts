import { randomUUID } from "node:crypto";
import {
  defineAction,
  defineApplication,
  type ActionTransaction,
  type ApplicationDefinition,
} from "@vibress/platform-kernel";
import {
  createWorkerEnvelope,
  type WorkerEnvelope,
} from "@vibress/tenancy";

export const REFERENCE_APPLICATION_ID = "reference-crm";

export const REFERENCE_PERMISSIONS = Object.freeze({
  readCustomers: "crm.customers.read",
  createCustomer: "crm.customers.create",
  updateCustomer: "crm.customers.update",
  deleteCustomer: "crm.customers.delete",
  archiveCustomer: "crm.customers.archive",
});

export const PLATFORM_ACTION_REQUESTED_EVENT =
  "platform.action.requested" as const;

export const REFERENCE_OUTBOX_ENVELOPE_VERSION = 1 as const;

export interface ReferenceCustomer {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
}

export interface CreateCustomerInput {
  readonly name: string;
  readonly email: string | null;
}

export interface UpdateCustomerInput {
  readonly name?: string;
  readonly email?: string | null;
}

export interface ArchiveCustomerInput {
  readonly reason: string | null;
  readonly idempotencyKey: string | null;
}

export type ReferenceActionErrorStatus = 400 | 403 | 404;

export interface ReferenceActionHttpErrorBody {
  readonly status: ReferenceActionErrorStatus;
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

export interface ReferencePlatformActionPayload {
  readonly applicationId: string;
  readonly installationId: string;
  readonly tenantId: string;
  readonly actionId: string;
  readonly resourceId: string;
  readonly recordId: string;
  readonly principalId: string;
}

export interface ReferenceOutboxEventEnvelope {
  readonly version: typeof REFERENCE_OUTBOX_ENVELOPE_VERSION;
  readonly eventType: typeof PLATFORM_ACTION_REQUESTED_EVENT;
  readonly payload: ReferencePlatformActionPayload;
}

export interface ReferenceEmittedOutboxEvent {
  readonly id: string;
  readonly eventType: typeof PLATFORM_ACTION_REQUESTED_EVENT;
  readonly envelope: ReferenceOutboxEventEnvelope;
}

export interface ReferenceApplicationOptions {
  readonly id?: string;
  /**
   * Optional outbox emitter override. Defaults to inserting a version-1
   * `platform.action.requested` envelope into `outbox_events` inside the
   * caller's tenant transaction (matching `@vibress/events` `writeScopedOutboxEvent`).
   */
  readonly emitOutboxEvent?: (
    transaction: ActionTransaction,
    event: ReferenceEmittedOutboxEvent,
  ) => Promise<void>;
}

const noInput = (): null => null;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CUSTOMER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;

function actionHttpError(
  status: ReferenceActionErrorStatus,
  code: string,
  message: string,
): ReferenceActionHttpErrorBody {
  return { status, error: { code, message } };
}

export function isReferenceActionHttpErrorBody(
  value: unknown,
): value is ReferenceActionHttpErrorBody {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.status !== 400 &&
    candidate.status !== 403 &&
    candidate.status !== 404
  ) {
    return false;
  }
  if (
    typeof candidate.error !== "object" ||
    candidate.error === null ||
    Array.isArray(candidate.error)
  ) {
    return false;
  }
  const err = candidate.error as Record<string, unknown>;
  return typeof err.code === "string" && typeof err.message === "string";
}

export function parseCustomerId(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!CUSTOMER_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function parseCreateCustomerInput(value: unknown): CreateCustomerInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("request body must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (name.length === 0 || name.length > 200) {
    throw new Error("name must be between 1 and 200 characters");
  }
  const rawEmail = record.email;
  if (
    rawEmail !== undefined &&
    rawEmail !== null &&
    typeof rawEmail !== "string"
  ) {
    throw new Error("email must be a string");
  }
  const email = typeof rawEmail === "string" ? rawEmail.trim() : null;
  if (email !== null && (email.length > 320 || !EMAIL_PATTERN.test(email))) {
    throw new Error("email is not a valid address");
  }
  return { name, email };
}

export function parseUpdateCustomerInput(value: unknown): UpdateCustomerInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("request body must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const hasName = "name" in record && record.name !== undefined;
  const hasEmail = "email" in record && record.email !== undefined;

  if (!hasName && !hasEmail) {
    throw new Error("at least one of name or email must be provided");
  }

  let name: string | undefined;
  if (hasName) {
    if (typeof record.name !== "string") {
      throw new Error("name must be a string");
    }
    const trimmed = record.name.trim();
    if (trimmed.length === 0 || trimmed.length > 200) {
      throw new Error("name must be between 1 and 200 characters");
    }
    name = trimmed;
  }

  let email: string | null | undefined;
  if (hasEmail) {
    const rawEmail = record.email;
    if (rawEmail !== null && typeof rawEmail !== "string") {
      throw new Error("email must be a string or null");
    }
    if (typeof rawEmail === "string") {
      const trimmed = rawEmail.trim();
      if (trimmed.length > 320 || !EMAIL_PATTERN.test(trimmed)) {
        throw new Error("email is not a valid address");
      }
      email = trimmed;
    } else {
      email = null;
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(email !== undefined ? { email } : {}),
  };
}

export function parseArchiveCustomerInput(
  value: unknown,
): ArchiveCustomerInput {
  if (value === null || value === undefined) {
    return { reason: null, idempotencyKey: null };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("request body must be a JSON object");
  }
  const record = value as Record<string, unknown>;

  let reason: string | null = null;
  if (record.reason !== undefined && record.reason !== null) {
    if (typeof record.reason !== "string") {
      throw new Error("reason must be a string");
    }
    const trimmed = record.reason.trim();
    if (trimmed.length === 0 || trimmed.length > 500) {
      throw new Error("reason must be between 1 and 500 characters");
    }
    reason = trimmed;
  }

  let idempotencyKey: string | null = null;
  if (record.idempotencyKey !== undefined && record.idempotencyKey !== null) {
    if (typeof record.idempotencyKey !== "string") {
      throw new Error("idempotencyKey must be a string");
    }
    const trimmed = record.idempotencyKey.trim();
    if (!IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
      throw new Error("idempotencyKey must be 1-128 safe identifier characters");
    }
    idempotencyKey = trimmed;
  }

  return { reason, idempotencyKey };
}

async function writeDefaultScopedOutboxEvent(
  transaction: ActionTransaction,
  event: ReferenceEmittedOutboxEvent,
): Promise<void> {
  await transaction.query(
    `INSERT INTO outbox_events (id, event_type, payload, status, attempts)
     VALUES ($1, $2, $3::jsonb, 'pending', 0)
     ON CONFLICT (id) DO NOTHING`,
    [event.id, event.eventType, JSON.stringify(event.envelope)],
  );
}

/**
 * Converts a durable `ReferenceEmittedOutboxEvent` into a signed
 * `WorkerEnvelope` consumable by `PlatformActionWorker` / `executePlatformActionJob`.
 */
export function createReferenceActionWorkerEnvelope(
  event: ReferenceEmittedOutboxEvent,
  options: {
    readonly secret: string;
    readonly schemaRevision?: string;
    readonly issuedAt?: number;
    readonly keyId?: string;
  },
): WorkerEnvelope {
  const { payload } = event.envelope;
  return createWorkerEnvelope(
    {
      applicationId: payload.applicationId,
      installationId: payload.installationId,
      tenantId: payload.tenantId,
      principalId: payload.principalId,
      jobType: `${payload.applicationId}.${payload.actionId}`,
      schemaRevision: options.schemaRevision ?? "1.0.0",
      nonce: event.id,
      issuedAt: options.issuedAt ?? Date.now(),
      payload: {
        actionId: payload.actionId,
        resourceId: payload.resourceId,
        recordId: payload.recordId,
      },
      ...(options.keyId ? { keyId: options.keyId } : {}),
    },
    options.secret,
  );
}

export function createReferenceApplication(
  options: ReferenceApplicationOptions = {},
): ApplicationDefinition {
  const id = options.id ?? REFERENCE_APPLICATION_ID;
  const emitOutboxEvent =
    options.emitOutboxEvent ?? writeDefaultScopedOutboxEvent;

  return defineApplication({
    id,
    name: "Reference CRM",
    version: "1.0.0",
    actions: {
      health: defineAction({
        name: "health",
        permission: "platform.health",
        input: noInput,
        handler: async () => ({
          status: "ok",
          application: id,
        }),
      }),
      listCustomers: defineAction({
        name: "listCustomers",
        permission: REFERENCE_PERMISSIONS.readCustomers,
        input: noInput,
        handler: async ({ transaction }) => {
          const result = await transaction.query<ReferenceCustomer>(
            `SELECT id, name, email
               FROM platform_crm_customers
              ORDER BY created_at, id`,
          );
          return { customers: result.rows };
        },
      }),
      createCustomer: defineAction({
        name: "createCustomer",
        permission: REFERENCE_PERMISSIONS.createCustomer,
        input: parseCreateCustomerInput,
        handler: async ({ context, input, transaction }) => {
          if (!context.tenantId) {
            throw new Error("createCustomer requires a verified tenant scope");
          }
          const result = await transaction.query<ReferenceCustomer>(
            `INSERT INTO platform_crm_customers
               (id, application_id, tenant_id, name, email)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, name, email`,
            [
              randomUUID(),
              context.applicationId,
              context.tenantId,
              input.name,
              input.email,
            ],
          );
          return result.rows[0];
        },
      }),
      updateCustomer: defineAction({
        name: "updateCustomer",
        permission: REFERENCE_PERMISSIONS.updateCustomer,
        input: parseUpdateCustomerInput,
        handler: async ({ context, input, transaction, pathParameters }) => {
          if (!context.tenantId) {
            return actionHttpError(
              403,
              "tenant_scope_required",
              "updateCustomer requires a verified tenant scope",
            );
          }
          const customerId = parseCustomerId(pathParameters.id);
          if (!customerId) {
            return actionHttpError(
              400,
              "invalid_customer_id",
              "customer id path parameter is invalid",
            );
          }

          const assignments: string[] = [];
          const values: unknown[] = [];
          if (input.name !== undefined) {
            values.push(input.name);
            assignments.push(`name = $${values.length}`);
          }
          if (input.email !== undefined) {
            values.push(input.email);
            assignments.push(`email = $${values.length}`);
          }

          values.push(customerId, context.applicationId, context.tenantId);
          const idParam = values.length - 2;
          const appParam = values.length - 1;
          const tenantParam = values.length;

          const result = await transaction.query<ReferenceCustomer>(
            `UPDATE platform_crm_customers
                SET ${assignments.join(", ")}
              WHERE id = $${idParam}
                AND application_id = $${appParam}
                AND tenant_id = $${tenantParam}
              RETURNING id, name, email`,
            values,
          );
          const updated = result.rows[0];
          if (!updated) {
            return actionHttpError(
              404,
              "customer_not_found",
              "customer was not found in the active tenant",
            );
          }
          return updated;
        },
      }),
      deleteCustomer: defineAction({
        name: "deleteCustomer",
        permission: REFERENCE_PERMISSIONS.deleteCustomer,
        input: noInput,
        handler: async ({ context, transaction, pathParameters }) => {
          if (!context.tenantId) {
            return actionHttpError(
              403,
              "tenant_scope_required",
              "deleteCustomer requires a verified tenant scope",
            );
          }
          const customerId = parseCustomerId(pathParameters.id);
          if (!customerId) {
            return actionHttpError(
              400,
              "invalid_customer_id",
              "customer id path parameter is invalid",
            );
          }
          const result = await transaction.query<ReferenceCustomer>(
            `DELETE FROM platform_crm_customers
              WHERE id = $1
                AND application_id = $2
                AND tenant_id = $3
              RETURNING id, name, email`,
            [customerId, context.applicationId, context.tenantId],
          );
          const deleted = result.rows[0];
          if (!deleted) {
            return actionHttpError(
              404,
              "customer_not_found",
              "customer was not found in the active tenant",
            );
          }
          return { deleted: true, customer: deleted };
        },
      }),
      archiveCustomer: defineAction({
        name: "archiveCustomer",
        permission: REFERENCE_PERMISSIONS.archiveCustomer,
        input: parseArchiveCustomerInput,
        handler: async ({ context, input, transaction, pathParameters }) => {
          if (!context.tenantId || !context.principal) {
            return actionHttpError(
              403,
              "tenant_scope_required",
              "archiveCustomer requires an authenticated tenant scope",
            );
          }
          const customerId = parseCustomerId(pathParameters.id);
          if (!customerId) {
            return actionHttpError(
              400,
              "invalid_customer_id",
              "customer id path parameter is invalid",
            );
          }

          const result = await transaction.query<ReferenceCustomer>(
            `UPDATE platform_crm_customers
                SET name = CASE
                      WHEN name LIKE '[ARCHIVED] %' THEN name
                      ELSE '[ARCHIVED] ' || name
                    END
              WHERE id = $1
                AND application_id = $2
                AND tenant_id = $3
              RETURNING id, name, email`,
            [customerId, context.applicationId, context.tenantId],
          );
          const archivedCustomer = result.rows[0];
          if (!archivedCustomer) {
            return actionHttpError(
              404,
              "customer_not_found",
              "customer was not found in the active tenant",
            );
          }

          const eventId = input.idempotencyKey
            ? `archive:${context.applicationId}:${context.tenantId}:${archivedCustomer.id}:${input.idempotencyKey}`
            : randomUUID();
          const envelope: ReferenceOutboxEventEnvelope = {
            version: REFERENCE_OUTBOX_ENVELOPE_VERSION,
            eventType: PLATFORM_ACTION_REQUESTED_EVENT,
            payload: {
              applicationId: context.applicationId,
              installationId: context.installationId,
              tenantId: context.tenantId,
              actionId: "archiveCustomer",
              resourceId: "platform_crm_customers",
              recordId: archivedCustomer.id,
              principalId: context.principal.id,
            },
          };
          const outboxEvent: ReferenceEmittedOutboxEvent = {
            id: eventId,
            eventType: PLATFORM_ACTION_REQUESTED_EVENT,
            envelope,
          };

          await emitOutboxEvent(transaction, outboxEvent);

          return {
            customer: archivedCustomer,
            archived: true,
            reason: input.reason,
            outboxEvent,
          };
        },
      }),
    },
    http: [
      { method: "GET", path: "/health", action: "health", auth: "public" },
      {
        method: "GET",
        path: "/crm/customers",
        action: "listCustomers",
        auth: "member",
      },
      {
        method: "POST",
        path: "/crm/customers",
        action: "createCustomer",
        auth: "staff",
      },
      {
        method: "PATCH",
        path: "/crm/customers/:id",
        action: "updateCustomer",
        auth: "staff",
      },
      {
        method: "PUT",
        path: "/crm/customers/:id",
        action: "updateCustomer",
        auth: "staff",
      },
      {
        method: "DELETE",
        path: "/crm/customers/:id",
        action: "deleteCustomer",
        auth: "staff",
      },
      {
        method: "POST",
        path: "/crm/customers/:id/archive",
        action: "archiveCustomer",
        auth: "staff",
      },
    ],
  });
}
