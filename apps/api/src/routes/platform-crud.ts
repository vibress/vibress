import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  CrudContractError,
  M04RuntimeError,
  validateCrudValue,
  validateCustomRouteRequest,
  type CrudOperationDescriptor,
  type CrudValueSchema,
  type M04PrincipalScope,
  type M04RuntimeActivation,
} from "@vibress/schema-engine";

export type ScopedQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;

export interface PlatformCrudCustomActionContext {
  readonly op: CrudOperationDescriptor;
  readonly scope: M04PrincipalScope;
  readonly id: string;
  readonly currentData: Record<string, unknown>;
  readonly inputData: Record<string, unknown>;
  readonly query: ScopedQueryFn;
}

export interface PlatformCrudMutationHookContext {
  readonly op: CrudOperationDescriptor;
  readonly scope: M04PrincipalScope;
  readonly recordId: string;
  readonly version: number;
  readonly data: Record<string, unknown>;
  readonly query: ScopedQueryFn;
}

export interface PlatformCrudRouteOptions {
  readonly pool: Pool;
  readonly runtimeActivation?: M04RuntimeActivation;
  readonly operations: readonly CrudOperationDescriptor[];
  readonly allowedOrigins: readonly string[];
  readonly resolveScope: (request: FastifyRequest) => Promise<M04PrincipalScope | null>;
  readonly basePath?: "/api/platform/v1" | "/generated/v1";
  readonly queryTimeoutMs?: number;
  readonly maxPayloadBytes?: number;
  readonly maxInFlightPerInstallation?: number;
  readonly rateLimit?: { readonly max: number; readonly timeWindow: string };
  readonly validateOrigin?: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  readonly validateFieldValues?: boolean;
  readonly customActionHandlers?: Readonly<
    Record<string, (ctx: PlatformCrudCustomActionContext) => Promise<Record<string, unknown>>>
  >;
  readonly onMutation?: (ctx: PlatformCrudMutationHookContext) => Promise<void>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_LIST_QUERY_KEYS = new Set(["limit", "cursor"]);

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.status(status).send({ error: code, message });
}

function hasForbiddenKeys(obj: unknown): boolean {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key === "string" && FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseExpectedVersion(
  request: FastifyRequest,
  bodyVersion: unknown,
  queryVersion?: unknown,
): number | null {
  const headerVal = request.headers["x-resource-version"];
  const raw =
    bodyVersion !== undefined
      ? bodyVersion
      : headerVal !== undefined
        ? headerVal
        : queryVersion;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 ? raw : null;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

function encodeCursor(createdAt: unknown, id: string): string {
  const iso = createdAt instanceof Date ? createdAt.toISOString() : String(createdAt);
  return Buffer.from(JSON.stringify({ c: iso, i: id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      c?: unknown;
      i?: unknown;
    };
    if (typeof parsed.c !== "string" || typeof parsed.i !== "string" || !parsed.i) {
      return null;
    }
    if (Number.isNaN(Date.parse(parsed.c))) return null;
    return { createdAt: parsed.c, id: parsed.i };
  } catch {
    return null;
  }
}

export function registerPlatformCrudRoutes(
  fastify: FastifyInstance,
  options: PlatformCrudRouteOptions,
): void {
  const activation = options.runtimeActivation ?? "DISABLED";
  const basePath = options.basePath ?? "/api/platform/v1";
  const queryTimeoutMs = options.queryTimeoutMs ?? 10_000;
  const maxPayloadBytes = options.maxPayloadBytes ?? 65_536;
  const maxInFlightPerInstallation = options.maxInFlightPerInstallation ?? 32;
  const validateFields = options.validateFieldValues !== false;
  const routeRateLimit = options.rateLimit ?? { max: 120, timeWindow: "1 minute" };
  const inFlightByInstallation = new Map<string, number>();

  const byKey = new Map<string, CrudOperationDescriptor>();
  for (const op of options.operations) {
    if (op.action === "custom" && op.customAction) {
      byKey.set(`${op.resourceId}:custom:${op.customAction}`, op);
    } else {
      byKey.set(`${op.resourceId}:${op.action}`, op);
    }
  }

  const writePreHandler = options.validateOrigin ? [options.validateOrigin] : [];

  const guardRuntime = async (
    request: FastifyRequest,
    reply: FastifyReply,
    resourceId: string,
    actionKey: string,
  ): Promise<{ op: CrudOperationDescriptor; scope: M04PrincipalScope } | null> => {
    if (activation !== "AUTHORIZED") {
      sendError(reply, 503, "RUNTIME_DISABLED", "M04 Batch 03 Runtime is disabled");
      return null;
    }
    if (request.body !== undefined) {
      const payloadBytes = Buffer.byteLength(JSON.stringify(request.body), "utf8");
      if (payloadBytes > maxPayloadBytes) {
        sendError(
          reply,
          413,
          "PAYLOAD_TOO_LARGE",
          `payload size ${payloadBytes} exceeds limit of ${maxPayloadBytes} bytes`,
        );
        return null;
      }
    }
    const op = byKey.get(`${resourceId}:${actionKey}`);
    if (!op) {
      sendError(reply, 404, "NOT_FOUND", `unknown operation ${resourceId}:${actionKey}`);
      return null;
    }
    const scope = await options.resolveScope(request);
    if (!scope) {
      sendError(reply, 401, "UNAUTHENTICATED", "authenticated principal required");
      return null;
    }
    try {
      validateCustomRouteRequest(
        op,
        scope,
        request.headers as Record<string, string | undefined>,
        options.allowedOrigins,
      );
    } catch (err) {
      if (err instanceof M04RuntimeError) {
        const status = err.code === "FORBIDDEN" ? 403 : err.code === "IDEMPOTENCY_REQUIRED" ? 400 : 400;
        sendError(reply, status, err.code, err.message);
        return null;
      }
      throw err;
    }
    return { op, scope };
  };

  const withScopedTx = async <T>(
    scope: M04PrincipalScope,
    fn: (query: ScopedQueryFn) => Promise<T>,
  ): Promise<T> => {
    const activeCount = inFlightByInstallation.get(scope.installationId) ?? 0;
    if (activeCount >= maxInFlightPerInstallation) {
      const limitErr = new Error(
        `installation ${scope.installationId} exceeded max concurrent operations (${maxInFlightPerInstallation})`,
      ) as Error & { statusCode?: number; code?: string };
      limitErr.statusCode = 429;
      limitErr.code = "CONCURRENCY_LIMIT_EXCEEDED";
      throw limitErr;
    }
    inFlightByInstallation.set(scope.installationId, activeCount + 1);
    const client = await options.pool.connect();
    let beginSucceeded = false;
    let commitAttempted = false;
    let destroy = false;
    try {
      const beginRes = await client.query("BEGIN");
      if (beginRes.command !== "BEGIN") {
        destroy = true;
        throw new Error("Scoped transaction did not start");
      }
      beginSucceeded = true;
      await client.query(
        `SELECT set_config('vibress.installation_id', $1, true),
                set_config('vibress.application_id', $2, true),
                set_config('vibress.tenant_id', $3, true),
                set_config('vibress.principal_id', $4, true),
                set_config('statement_timeout', $5, true)`,
        [
          scope.installationId,
          scope.applicationId,
          scope.tenantId ?? "",
          scope.principalId,
          String(queryTimeoutMs),
        ],
      );
      const res = await fn((sql, params) => client.query(sql, params));
      commitAttempted = true;
      const settlement = await client.query("COMMIT");
      if (settlement.command !== "COMMIT") {
        destroy = true;
        throw new Error("Scoped transaction did not commit");
      }
      return res;
    } catch (err) {
      if (!beginSucceeded || commitAttempted) {
        // Never reuse a connection when BEGIN failed or COMMIT outcome is uncertain.
        destroy = true;
      }
      if (beginSucceeded && !commitAttempted) {
        try {
          const settlement = await client.query("ROLLBACK");
          if (settlement.command !== "ROLLBACK") destroy = true;
        } catch {
          destroy = true;
        }
      }
      throw err;
    } finally {
      client.release(destroy);
      const remaining = (inFlightByInstallation.get(scope.installationId) ?? 1) - 1;
      if (remaining <= 0) {
        inFlightByInstallation.delete(scope.installationId);
      } else {
        inFlightByInstallation.set(scope.installationId, remaining);
      }
    }
  };

  const redactRow = (op: CrudOperationDescriptor, scope: M04PrincipalScope, row: Record<string, unknown>) => {
    const allowedRead = new Set(
      scope.readableFields
        ? op.authorization.readFieldIds.filter((f) => scope.readableFields!.includes(f))
        : op.authorization.readFieldIds,
    );
    const data = (row.data_json ?? {}) as Record<string, unknown>;
    const filtered: Record<string, unknown> = {};
    for (const k of allowedRead) {
      if (Object.hasOwn(data, k)) filtered[k] = data[k];
    }
    return { id: row.id, version: row.version, data: filtered };
  };

  const validateWriteFields = (
    op: CrudOperationDescriptor,
    scope: M04PrincipalScope,
    data: Record<string, unknown>,
    reply: FastifyReply,
  ): Record<string, unknown> | null => {
    if (hasForbiddenKeys(data)) {
      sendError(reply, 400, "INVALID_INPUT", "forbidden property key in payload");
      return null;
    }
    const allowedWrite = new Set(
      scope.writableFields
        ? op.authorization.writeFieldIds.filter((f) => scope.writableFields!.includes(f))
        : op.authorization.writeFieldIds,
    );
    for (const key of Object.keys(data)) {
      if (!allowedWrite.has(key)) {
        sendError(reply, 403, "FIELD_WRITE_DENIED", `field ${key} is not writable`);
        return null;
      }
    }
    if (validateFields && op.input.properties.data) {
      try {
        return validateCrudValue(
          op.input.properties.data as CrudValueSchema,
          data,
          op.cost.maxInputBytes,
        ) as Record<string, unknown>;
      } catch (err) {
        if (err instanceof CrudContractError) {
          sendError(reply, 400, err.code, "payload failed field schema validation");
          return null;
        }
        throw err;
      }
    }
    return data;
  };

  const readIdempotencyKey = (request: FastifyRequest): string | null => {
    const raw = request.headers["idempotency-key"];
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
  };

  const runIdempotentMutation = async (
    request: FastifyRequest,
    reply: FastifyReply,
    op: CrudOperationDescriptor,
    scope: M04PrincipalScope,
    requestIdentity: Record<string, unknown>,
    execute: (q: ScopedQueryFn) => Promise<{ status: number; body: Record<string, unknown> }>,
  ) => {
    const idemKey = readIdempotencyKey(request);
    if (!idemKey) {
      const outcome = await withScopedTx(scope, execute);
      return reply.status(outcome.status).send(outcome.body);
    }

    const requestDigest = sha256Hex(
      canonicalJson({
        operationId: op.operationId,
        method: request.method,
        route: request.url.split("?")[0] ?? "",
        ...requestIdentity,
      }),
    );

    const outcome = await withScopedTx(scope, async (q) => {
      const existing = await q(
        `SELECT request_digest, response_status, response_body_json
           FROM platform_api_idempotency_receipts
          WHERE installation_id = $1
            AND application_id = $2
            AND tenant_id = $3
            AND principal_id = $4
            AND operation_id = $5
            AND idempotency_key = $6
          FOR UPDATE`,
        [
          scope.installationId,
          scope.applicationId,
          scope.tenantId ?? "",
          scope.principalId,
          op.operationId,
          idemKey,
        ],
      );
      if (existing.rows[0]) {
        const row = existing.rows[0];
        if (row.request_digest !== requestDigest) {
          return {
            status: 409,
            body: {
              error: "IDEMPOTENCY_CONFLICT",
              message: "idempotency-key was already used with a different payload",
            },
          };
        }
        return {
          status: Number(row.response_status),
          body: row.response_body_json as Record<string, unknown>,
        };
      }

      const fresh = await execute(q);
      if (fresh.status >= 200 && fresh.status < 300) {
        await q(
          `INSERT INTO platform_api_idempotency_receipts
             (installation_id, application_id, tenant_id, principal_id, operation_id,
              idempotency_key, http_method, route_path, request_digest,
              response_status, response_body_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
          [
            scope.installationId,
            scope.applicationId,
            scope.tenantId ?? "",
            scope.principalId,
            op.operationId,
            idemKey,
            request.method,
            request.url.split("?")[0] ?? "",
            requestDigest,
            fresh.status,
            JSON.stringify(fresh.body),
          ],
        );
      }
      return fresh;
    });

    return reply.status(outcome.status).send(outcome.body);
  };

  fastify.get(
    `${basePath}/:resourceId`,
    { config: { rateLimit: routeRateLimit } },
    async (request, reply) => {
      const { resourceId } = request.params as { resourceId: string };
      const ctx = await guardRuntime(request, reply, resourceId, "list");
      if (!ctx) return;

      const queryObj = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(queryObj)) {
        if (!ALLOWED_LIST_QUERY_KEYS.has(key)) {
          return sendError(
            reply,
            400,
            "COST_EXCEEDED",
            `unsupported query parameter ${key}; filter, sort, count, and export are disabled`,
          );
        }
      }

      let limit = ctx.op.cost.maxRows;
      const hasPaginationParams =
        queryObj.limit !== undefined || queryObj.cursor !== undefined;
      if (queryObj.limit !== undefined) {
        const parsedLimit = Number(queryObj.limit);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > ctx.op.cost.maxRows) {
          return sendError(
            reply,
            400,
            "COST_EXCEEDED",
            `limit must be an integer between 1 and ${ctx.op.cost.maxRows}`,
          );
        }
        limit = parsedLimit;
      }

      let cursorVal: { createdAt: string; id: string } | null = null;
      if (queryObj.cursor !== undefined) {
        if (typeof queryObj.cursor !== "string") {
          return sendError(reply, 400, "INVALID_INPUT", "invalid cursor");
        }
        cursorVal = decodeCursor(queryObj.cursor);
        if (!cursorVal) {
          return sendError(reply, 400, "INVALID_INPUT", "invalid cursor");
        }
      }

      const rows = await withScopedTx(ctx.scope, async (q) => {
        if (cursorVal) {
          const r = await q(
            `SELECT id, version, data_json,
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
               FROM platform_crm_records
              WHERE application_id = $1 AND tenant_id = $2 AND resource_id = $3
                AND (created_at, id) > ($4::timestamptz, $5)
              ORDER BY created_at ASC, id ASC
              LIMIT $6`,
            [
              ctx.scope.applicationId,
              ctx.scope.tenantId,
              resourceId,
              cursorVal.createdAt,
              cursorVal.id,
              limit + 1,
            ],
          );
          return r.rows;
        }
        const r = await q(
          `SELECT id, version, data_json,
                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
             FROM platform_crm_records
            WHERE application_id = $1 AND tenant_id = $2 AND resource_id = $3
            ORDER BY created_at ASC, id ASC
            LIMIT $4`,
          [ctx.scope.applicationId, ctx.scope.tenantId, resourceId, limit + 1],
        );
        return r.rows;
      });

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map((r) => redactRow(ctx.op, ctx.scope, r));
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor =
        hasMore && lastRow ? encodeCursor(lastRow.created_at, String(lastRow.id)) : null;

      if (hasPaginationParams || nextCursor !== null) {
        return reply.send({ items, nextCursor });
      }
      return reply.send({ items });
    },
  );

  fastify.get(
    `${basePath}/:resourceId/:id`,
    { config: { rateLimit: routeRateLimit } },
    async (request, reply) => {
      const { resourceId, id } = request.params as { resourceId: string; id: string };
      const ctx = await guardRuntime(request, reply, resourceId, "get");
      if (!ctx) return;
      const row = await withScopedTx(ctx.scope, async (q) => {
        const r = await q(
          `SELECT id, version, data_json
             FROM platform_crm_records
            WHERE id = $1 AND application_id = $2 AND tenant_id = $3 AND resource_id = $4`,
          [id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId],
        );
        return r.rows[0] ?? null;
      });
      if (!row) return sendError(reply, 404, "NOT_FOUND", "record not found");
      return reply.send(redactRow(ctx.op, ctx.scope, row));
    },
  );

  fastify.post(
    `${basePath}/:resourceId`,
    { config: { rateLimit: routeRateLimit }, preHandler: writePreHandler },
    async (request, reply) => {
      const { resourceId } = request.params as { resourceId: string };
      const ctx = await guardRuntime(request, reply, resourceId, "create");
      if (!ctx) return;

      if (!request.body || typeof request.body !== "object" || Array.isArray(request.body) || hasForbiddenKeys(request.body)) {
        return sendError(reply, 400, "INVALID_INPUT", "request body must be a plain JSON object");
      }
      const rawBody = request.body as Record<string, unknown>;
      const payload =
        Object.hasOwn(rawBody, "data") &&
        Object.keys(rawBody).length === 1 &&
        !ctx.op.authorization.exposedFieldIds.includes("data") &&
        rawBody.data &&
        typeof rawBody.data === "object" &&
        !Array.isArray(rawBody.data)
          ? (rawBody.data as Record<string, unknown>)
          : rawBody;

      const validatedData = validateWriteFields(ctx.op, ctx.scope, payload, reply);
      if (!validatedData) return;

      return runIdempotentMutation(
        request,
        reply,
        ctx.op,
        ctx.scope,
        { payload: validatedData },
        async (q) => {
          const id = `rec_${randomUUID()}`;
          const r = await q(
            `INSERT INTO platform_crm_records (id, application_id, tenant_id, resource_id, version, data_json)
             VALUES ($1, $2, $3, $4, 1, $5::jsonb)
             RETURNING id, version, data_json`,
            [id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId, JSON.stringify(validatedData)],
          );
          const row = r.rows[0]!;
          if (options.onMutation) {
            await options.onMutation({
              op: ctx.op,
              scope: ctx.scope,
              recordId: id,
              version: Number(row.version),
              data: validatedData,
              query: q,
            });
          }
          return { status: 201, body: redactRow(ctx.op, ctx.scope, row) };
        },
      );
    },
  );

  fastify.patch(
    `${basePath}/:resourceId/:id`,
    { config: { rateLimit: routeRateLimit }, preHandler: writePreHandler },
    async (request, reply) => {
      const { resourceId, id } = request.params as { resourceId: string; id: string };
      const ctx = await guardRuntime(request, reply, resourceId, "update");
      if (!ctx) return;

      if (!request.body || typeof request.body !== "object" || Array.isArray(request.body) || hasForbiddenKeys(request.body)) {
        return sendError(reply, 400, "INVALID_INPUT", "request body must be a plain JSON object");
      }
      const body = request.body as { version?: unknown; data?: unknown };
      if (!body.data || typeof body.data !== "object" || Array.isArray(body.data) || hasForbiddenKeys(body.data)) {
        return sendError(reply, 400, "INVALID_INPUT", "data object is required");
      }
      const rawData = body.data as Record<string, unknown>;
      if (Object.keys(rawData).length === 0) {
        return sendError(reply, 400, "INVALID_INPUT", "mutation payload cannot be empty");
      }

      const validatedData = validateWriteFields(ctx.op, ctx.scope, rawData, reply);
      if (!validatedData) return;

      const expectedVersion = parseExpectedVersion(request, body.version);
      if (ctx.op.requiresOptimisticConcurrency && expectedVersion === null) {
        return sendError(reply, 409, "CONFLICT", "expected version is required for optimistic concurrency");
      }

      return runIdempotentMutation(
        request,
        reply,
        ctx.op,
        ctx.scope,
        { id, expectedVersion, payload: validatedData },
        async (q) => {
          if (ctx.op.requiresOptimisticConcurrency) {
            const r = await q(
              `UPDATE platform_crm_records
                  SET data_json = data_json || $1::jsonb,
                      version = version + 1,
                      updated_at = now()
                WHERE id = $2 AND application_id = $3 AND tenant_id = $4 AND resource_id = $5 AND version = $6
                RETURNING id, version, data_json`,
              [
                JSON.stringify(validatedData),
                id,
                ctx.scope.applicationId,
                ctx.scope.tenantId,
                resourceId,
                expectedVersion,
              ],
            );
            if (r.rows[0]) {
              const updatedRow = r.rows[0];
              if (options.onMutation) {
                await options.onMutation({
                  op: ctx.op,
                  scope: ctx.scope,
                  recordId: id,
                  version: Number(updatedRow.version),
                  data: (updatedRow.data_json ?? {}) as Record<string, unknown>,
                  query: q,
                });
              }
              return { status: 200, body: redactRow(ctx.op, ctx.scope, updatedRow) };
            }
            const exists = await q(
              `SELECT id FROM platform_crm_records WHERE id = $1 AND application_id = $2 AND tenant_id = $3 AND resource_id = $4`,
              [id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId],
            );
            return exists.rows[0]
              ? { status: 409, body: { error: "CONFLICT", message: "version conflict" } }
              : { status: 404, body: { error: "NOT_FOUND", message: "record not found" } };
          }
          const r = await q(
            `UPDATE platform_crm_records
                SET data_json = data_json || $1::jsonb,
                    version = version + 1,
                    updated_at = now()
              WHERE id = $2 AND application_id = $3 AND tenant_id = $4 AND resource_id = $5
              RETURNING id, version, data_json`,
            [JSON.stringify(validatedData), id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId],
          );
          if (!r.rows[0]) {
            return { status: 404, body: { error: "NOT_FOUND", message: "record not found" } };
          }
          if (options.onMutation) {
            await options.onMutation({
              op: ctx.op,
              scope: ctx.scope,
              recordId: id,
              version: Number(r.rows[0].version),
              data: (r.rows[0].data_json ?? {}) as Record<string, unknown>,
              query: q,
            });
          }
          return { status: 200, body: redactRow(ctx.op, ctx.scope, r.rows[0]) };
        },
      );
    },
  );

  fastify.delete(
    `${basePath}/:resourceId/:id`,
    { config: { rateLimit: routeRateLimit }, preHandler: writePreHandler },
    async (request, reply) => {
      const { resourceId, id } = request.params as { resourceId: string; id: string };
      const ctx = await guardRuntime(request, reply, resourceId, "delete");
      if (!ctx) return;

      const body = (request.body ?? {}) as { version?: unknown };
      const query = (request.query ?? {}) as { version?: unknown };
      const expectedVersion = parseExpectedVersion(request, body.version, query.version);
      if (ctx.op.requiresOptimisticConcurrency && expectedVersion === null) {
        return sendError(reply, 409, "CONFLICT", "expected version is required for optimistic concurrency");
      }

      return runIdempotentMutation(
        request,
        reply,
        ctx.op,
        ctx.scope,
        { id, expectedVersion },
        async (q) => {
          if (ctx.op.requiresOptimisticConcurrency) {
            const r = await q(
              `DELETE FROM platform_crm_records
                WHERE id = $1 AND application_id = $2 AND tenant_id = $3 AND resource_id = $4 AND version = $5
                RETURNING id`,
              [id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId, expectedVersion],
            );
            if (r.rows[0]) {
              if (options.onMutation) {
                await options.onMutation({
                  op: ctx.op,
                  scope: ctx.scope,
                  recordId: id,
                  version: expectedVersion ?? 1,
                  data: {},
                  query: q,
                });
              }
              return { status: 200, body: { deleted: true, id } };
            }
            const exists = await q(
              `SELECT id FROM platform_crm_records WHERE id = $1 AND application_id = $2 AND tenant_id = $3 AND resource_id = $4`,
              [id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId],
            );
            return exists.rows[0]
              ? { status: 409, body: { error: "CONFLICT", message: "version conflict" } }
              : { status: 404, body: { error: "NOT_FOUND", message: "record not found" } };
          }
          const r = await q(
            `DELETE FROM platform_crm_records
              WHERE id = $1 AND application_id = $2 AND tenant_id = $3 AND resource_id = $4
              RETURNING id`,
            [id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId],
          );
          if (!r.rows[0]) {
            return { status: 404, body: { error: "NOT_FOUND", message: "record not found" } };
          }
          if (options.onMutation) {
            await options.onMutation({
              op: ctx.op,
              scope: ctx.scope,
              recordId: id,
              version: 1,
              data: {},
              query: q,
            });
          }
          return { status: 200, body: { deleted: true, id } };
        },
      );
    },
  );

  fastify.post(
    `${basePath}/:resourceId/actions/:actionId/:id`,
    { config: { rateLimit: routeRateLimit }, preHandler: writePreHandler },
    async (request, reply) => {
      const { resourceId, actionId, id } = request.params as {
        resourceId: string;
        actionId: string;
        id: string;
      };
      const ctx = await guardRuntime(request, reply, resourceId, `custom:${actionId}`);
      if (!ctx) return;

      if (!request.body || typeof request.body !== "object" || Array.isArray(request.body) || hasForbiddenKeys(request.body)) {
        return sendError(reply, 400, "INVALID_INPUT", "request body must be a plain JSON object");
      }
      const body = request.body as { version?: unknown; data?: unknown };
      const rawData =
        body.data !== undefined
          ? body.data
          : Object.fromEntries(Object.entries(body).filter(([k]) => k !== "version"));
      if (!rawData || typeof rawData !== "object" || Array.isArray(rawData) || hasForbiddenKeys(rawData)) {
        return sendError(reply, 400, "INVALID_INPUT", "action data must be a plain JSON object");
      }
      const validatedData = validateWriteFields(
        ctx.op,
        ctx.scope,
        rawData as Record<string, unknown>,
        reply,
      );
      if (!validatedData) return;

      const expectedVersion = parseExpectedVersion(request, body.version);
      if (ctx.op.requiresOptimisticConcurrency && expectedVersion === null) {
        return sendError(reply, 409, "CONFLICT", "expected version is required for optimistic concurrency");
      }

      return runIdempotentMutation(
        request,
        reply,
        ctx.op,
        ctx.scope,
        { id, actionId, expectedVersion, payload: validatedData },
        async (q) => {
          const locked = await q(
            `SELECT id, version, data_json
               FROM platform_crm_records
              WHERE id = $1 AND application_id = $2 AND tenant_id = $3 AND resource_id = $4
              FOR UPDATE`,
            [id, ctx.scope.applicationId, ctx.scope.tenantId, resourceId],
          );
          const existing = locked.rows[0];
          if (!existing) {
            return { status: 404, body: { error: "NOT_FOUND", message: "record not found" } };
          }
          if (
            ctx.op.requiresOptimisticConcurrency &&
            Number(existing.version) !== expectedVersion
          ) {
            return { status: 409, body: { error: "CONFLICT", message: "version conflict" } };
          }

          const currentData = (existing.data_json ?? {}) as Record<string, unknown>;
          const customHandler = options.customActionHandlers?.[ctx.op.operationId];
          const nextPatch = customHandler
            ? await customHandler({
                op: ctx.op,
                scope: ctx.scope,
                id,
                currentData,
                inputData: validatedData,
                query: q,
              })
            : validatedData;

          const updated = await q(
            `UPDATE platform_crm_records
                SET data_json = data_json || $1::jsonb,
                    version = version + 1,
                    updated_at = now()
              WHERE id = $2 AND application_id = $3 AND tenant_id = $4 AND resource_id = $5
              RETURNING id, version, data_json`,
            [
              JSON.stringify(nextPatch),
              id,
              ctx.scope.applicationId,
              ctx.scope.tenantId,
              resourceId,
            ],
          );
          const updatedRow = updated.rows[0]!;
          if (options.onMutation) {
            await options.onMutation({
              op: ctx.op,
              scope: ctx.scope,
              recordId: id,
              version: Number(updatedRow.version),
              data: (updatedRow.data_json ?? {}) as Record<string, unknown>,
              query: q,
            });
          }
          return { status: 200, body: redactRow(ctx.op, ctx.scope, updatedRow) };
        },
      );
    },
  );
}
