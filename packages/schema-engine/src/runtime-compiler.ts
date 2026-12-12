import type { CrudAdminMetadata, CrudOperationDescriptor } from "./crud-contracts";

export type M04RuntimeActivation = "DISABLED" | "AUTHORIZED";

export class M04RuntimeError extends Error {
  readonly code:
    | "RUNTIME_DISABLED"
    | "FORBIDDEN"
    | "TENANT_REQUIRED"
    | "FIELD_WRITE_DENIED"
    | "COST_EXCEEDED"
    | "INVALID_IDENTIFIER"
    | "CSRF_OR_HEADER_SPOOF"
    | "IDEMPOTENCY_REQUIRED";

  constructor(code: M04RuntimeError["code"], message: string) {
    super(message);
    this.name = "M04RuntimeError";
    this.code = code;
  }
}

export interface M04PrincipalScope {
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string | null;
  readonly principalId: string;
  readonly permissions: readonly string[];
  readonly readableFields?: readonly string[];
  readonly writableFields?: readonly string[];
}

export interface CompiledCrudSql {
  readonly operationId: string;
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly selectedFields: readonly string[];
  readonly redactedFields: readonly string[];
  readonly estimatedCost: number;
}

const IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertIdent(name: string): string {
  if (!IDENT_RE.test(name)) {
    throw new M04RuntimeError("INVALID_IDENTIFIER", `invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function assertScopeAuthorized(
  descriptor: CrudOperationDescriptor,
  scope: M04PrincipalScope,
): void {
  if (!scope.installationId || !scope.applicationId || !scope.principalId) {
    throw new M04RuntimeError("FORBIDDEN", "authenticated installation/application/principal required");
  }
  if (descriptor.authorization.requireTenantContext && !scope.tenantId) {
    throw new M04RuntimeError("TENANT_REQUIRED", "tenant context is required");
  }
  if (!scope.permissions.includes(descriptor.authorization.permission)) {
    throw new M04RuntimeError(
      "FORBIDDEN",
      `missing permission ${descriptor.authorization.permission}`,
    );
  }
}

export function compileParameterizedCrudSql(
  descriptor: CrudOperationDescriptor,
  scope: M04PrincipalScope,
  request: {
    readonly id?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly data?: Readonly<Record<string, unknown>>;
    readonly filterDepth?: number;
    readonly sortFields?: readonly string[];
    readonly expectedVersion?: number;
  } = {},
): CompiledCrudSql {
  assertScopeAuthorized(descriptor, scope);
  const table = assertIdent(`app_${descriptor.resourceId}`);
  const allowedRead = new Set(
    scope.readableFields
      ? descriptor.authorization.readFieldIds.filter((f) => scope.readableFields!.includes(f))
      : descriptor.authorization.readFieldIds,
  );
  const selectedFields = descriptor.authorization.readFieldIds.filter((f) => allowedRead.has(f));
  const redactedFields = descriptor.authorization.readFieldIds.filter((f) => !allowedRead.has(f));

  const allowedWrite = new Set(
    scope.writableFields
      ? descriptor.authorization.writeFieldIds.filter((f) => scope.writableFields!.includes(f))
      : descriptor.authorization.writeFieldIds,
  );

  if ((request.filterDepth ?? 0) > 2) {
    throw new M04RuntimeError("COST_EXCEEDED", "filter nesting depth exceeds guardrail (max 2)");
  }
  if ((request.sortFields?.length ?? 0) > 2) {
    throw new M04RuntimeError("COST_EXCEEDED", "sort fields exceed guardrail (max 2)");
  }

  const tenantParams: unknown[] = [scope.applicationId];
  const scopeWhere = descriptor.authorization.requireTenantContext
    ? (() => {
        tenantParams.push(scope.tenantId);
        return `"application_id" = $1 AND "tenant_id" = $2`;
      })()
    : `"application_id" = $1`;

  if (descriptor.action === "list") {
    const limit = Math.min(request.limit ?? descriptor.cost.maxRows, descriptor.cost.maxRows);
    const offset = Math.max(0, request.offset ?? 0);
    if (limit <= 0) throw new M04RuntimeError("COST_EXCEEDED", "limit must be positive");
    const cols = ["id", ...selectedFields].map(assertIdent).join(", ");
    const pLimit = tenantParams.length + 1;
    const pOffset = tenantParams.length + 2;
    return Object.freeze({
      operationId: descriptor.operationId,
      sql: `SELECT ${cols} FROM ${table} WHERE ${scopeWhere} ORDER BY "id" ASC LIMIT $${pLimit} OFFSET $${pOffset}`,
      params: Object.freeze([...tenantParams, limit, offset]),
      selectedFields: Object.freeze(selectedFields),
      redactedFields: Object.freeze(redactedFields),
      estimatedCost: limit,
    });
  }

  if (descriptor.action === "get") {
    if (!request.id) throw new M04RuntimeError("INVALID_IDENTIFIER", "record id required");
    const cols = ["id", ...selectedFields].map(assertIdent).join(", ");
    const pId = tenantParams.length + 1;
    return Object.freeze({
      operationId: descriptor.operationId,
      sql: `SELECT ${cols} FROM ${table} WHERE ${scopeWhere} AND "id" = $${pId}`,
      params: Object.freeze([...tenantParams, request.id]),
      selectedFields: Object.freeze(selectedFields),
      redactedFields: Object.freeze(redactedFields),
      estimatedCost: 1,
    });
  }

  if (descriptor.action === "delete") {
    if (!request.id) throw new M04RuntimeError("INVALID_IDENTIFIER", "record id required");
    const pId = tenantParams.length + 1;
    return Object.freeze({
      operationId: descriptor.operationId,
      sql: `DELETE FROM ${table} WHERE ${scopeWhere} AND "id" = $${pId} RETURNING "id"`,
      params: Object.freeze([...tenantParams, request.id]),
      selectedFields: Object.freeze([]),
      redactedFields: Object.freeze(redactedFields),
      estimatedCost: 1,
    });
  }

  const data = request.data ?? {};
  const keys = Object.keys(data);
  if (keys.length === 0) {
    throw new M04RuntimeError("INVALID_IDENTIFIER", "mutation payload cannot be empty");
  }
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k) || !allowedWrite.has(k)) {
      throw new M04RuntimeError("FIELD_WRITE_DENIED", `field ${k} is not writable`);
    }
  }

  if (descriptor.action === "create") {
    const baseCols = descriptor.authorization.requireTenantContext
      ? ["application_id", "tenant_id"]
      : ["application_id"];
    const allCols = [...baseCols, ...keys].map(assertIdent).join(", ");
    const values = [...tenantParams, ...keys.map((k) => data[k])];
    const placeholders = values.map((_, i) => `$${i + 1}`).join(", ");
    const retCols = ["id", ...selectedFields].map(assertIdent).join(", ");
    return Object.freeze({
      operationId: descriptor.operationId,
      sql: `INSERT INTO ${table} (${allCols}) VALUES (${placeholders}) RETURNING ${retCols}`,
      params: Object.freeze(values),
      selectedFields: Object.freeze(selectedFields),
      redactedFields: Object.freeze(redactedFields),
      estimatedCost: 2,
    });
  }

  // update
  if (!request.id) throw new M04RuntimeError("INVALID_IDENTIFIER", "record id required");
  const setClauses = keys.map((k, idx) => `${assertIdent(k)} = $${tenantParams.length + idx + 1}`);
  const params: unknown[] = [...tenantParams, ...keys.map((k) => data[k]), request.id];
  const pId = params.length;
  let versionClause = "";
  if (descriptor.requiresOptimisticConcurrency && request.expectedVersion !== undefined) {
    params.push(request.expectedVersion);
    versionClause = ` AND "version" = $${params.length}`;
  }
  const retCols = ["id", ...selectedFields].map(assertIdent).join(", ");
  return Object.freeze({
    operationId: descriptor.operationId,
    sql: `UPDATE ${table} SET ${setClauses.join(", ")} WHERE ${scopeWhere} AND "id" = $${pId}${versionClause} RETURNING ${retCols}`,
    params: Object.freeze(params),
    selectedFields: Object.freeze(selectedFields),
    redactedFields: Object.freeze(redactedFields),
    estimatedCost: 2,
  });
}

export function validateCustomRouteRequest(
  descriptor: CrudOperationDescriptor,
  scope: M04PrincipalScope,
  headers: Readonly<Record<string, string | undefined>>,
  allowedOrigins: readonly string[],
): void {
  assertScopeAuthorized(descriptor, scope);
  // Never accept caller-supplied tenant or application override headers.
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "x-tenant-id" || lower === "x-application-id" || lower === "x-installation-id") {
      throw new M04RuntimeError("CSRF_OR_HEADER_SPOOF", `caller-controlled header ${key} is forbidden`);
    }
  }
  const origin = headers.origin ?? headers.Origin;
  if (origin && !allowedOrigins.includes(origin)) {
    throw new M04RuntimeError("CSRF_OR_HEADER_SPOOF", `untrusted origin ${origin}`);
  }
  if (descriptor.idempotencyRequired && !headers["idempotency-key"]) {
    throw new M04RuntimeError("IDEMPOTENCY_REQUIRED", "idempotency-key header is required");
  }
}

export interface M04TransportAdapter {
  execute(op: CrudOperationDescriptor, input: unknown): Promise<unknown>;
}

export interface M04FetchTransportOptions {
  readonly baseUrl: string;
  readonly pathPrefix?: "/api/platform/v1" | "/generated/v1";
  readonly headers?:
    | Readonly<Record<string, string>>
    | (() => Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>);
  readonly fetchFn?: typeof fetch;
}

const HTTP_ERROR_CODES: Readonly<Record<number, M04RuntimeError["code"]>> = {
  400: "INVALID_IDENTIFIER",
  401: "FORBIDDEN",
  403: "FORBIDDEN",
  404: "INVALID_IDENTIFIER",
  409: "IDEMPOTENCY_REQUIRED",
  429: "COST_EXCEEDED",
  503: "RUNTIME_DISABLED",
};

/**
 * Real HTTP transport adapter for `createTypedApplicationClient` using standard `fetch`.
 * Maps `/generated/v1/:resourceId...` or `/api/platform/v1/:resourceId...` routes,
 * forwards `X-Resource-Version` and `Idempotency-Key`, and fails closed on non-2xx responses.
 */
export function createFetchTransportAdapter(
  options: M04FetchTransportOptions,
): M04TransportAdapter {
  const base = options.baseUrl.replace(/\/+$/, "");
  const prefix = options.pathPrefix ?? "/api/platform/v1";
  const doFetch = options.fetchFn ?? fetch;

  return {
    async execute(op: CrudOperationDescriptor, input: unknown): Promise<unknown> {
      const payload =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      let path = op.path.replace(/^\/generated\/v1/, prefix);
      if (typeof payload.id === "string") {
        path = path.replace("{id}", encodeURIComponent(payload.id));
      }
      if (op.action === "list") {
        const params = new URLSearchParams();
        if (payload.limit !== undefined) params.set("limit", String(payload.limit));
        if (typeof payload.cursor === "string") params.set("cursor", payload.cursor);
        const qs = params.toString();
        if (qs) path += `?${qs}`;
      }

      const extraHeaders =
        typeof options.headers === "function"
          ? await options.headers()
          : (options.headers ?? {});
      const headers: Record<string, string> = {
        ...extraHeaders,
      };
      if (payload.version !== undefined) {
        headers["x-resource-version"] = String(payload.version);
      }
      if (typeof payload.idempotencyKey === "string") {
        headers["idempotency-key"] = payload.idempotencyKey;
      }

      let bodyStr: string | undefined;
      if (op.method === "post" || op.method === "patch") {
        headers["content-type"] = "application/json";
        if (op.action === "create") {
          bodyStr = JSON.stringify(payload.data ?? payload);
        } else if (op.action === "update") {
          bodyStr = JSON.stringify({
            ...(payload.version !== undefined ? { version: payload.version } : {}),
            data: payload.data ?? {},
          });
        } else {
          bodyStr = JSON.stringify({
            ...(payload.version !== undefined ? { version: payload.version } : {}),
            data: payload.data ?? {},
          });
        }
      }

      const response = await doFetch(`${base}${path}`, {
        method: op.method.toUpperCase(),
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      });
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!response.ok) {
        const mapped = HTTP_ERROR_CODES[response.status] ?? "FORBIDDEN";
        const msg =
          typeof parsed.message === "string"
            ? parsed.message
            : `HTTP ${response.status}`;
        throw new M04RuntimeError(mapped, msg);
      }
      return parsed;
    },
  };
}

export function createTypedApplicationClient(options: {
  readonly runtimeActivation?: M04RuntimeActivation;
  readonly transport: M04TransportAdapter;
}) {
  const activation = options.runtimeActivation ?? "DISABLED";
  return {
    get activation(): M04RuntimeActivation {
      return activation;
    },
    async invoke(op: CrudOperationDescriptor, input: unknown): Promise<unknown> {
      if (activation !== "AUTHORIZED") {
        throw new M04RuntimeError(
          "RUNTIME_DISABLED",
          `M04 Batch 03 Runtime is ${activation}; authorization is required`,
        );
      }
      if (op.idempotencyRequired) {
        const rec =
          input && typeof input === "object"
            ? (input as Record<string, unknown>)
            : null;
        if (!rec || typeof rec.idempotencyKey !== "string" || !rec.idempotencyKey.trim()) {
          throw new M04RuntimeError(
            "IDEMPOTENCY_REQUIRED",
            `operation ${op.operationId} requires idempotencyKey`,
          );
        }
      }
      return options.transport.execute(op, input);
    },
  };
}

export interface CompiledAdminView {
  readonly resourceId: string;
  readonly locale: "ar" | "en";
  readonly dir: "rtl" | "ltr";
  readonly cacheKey: string;
  readonly visibleColumns: readonly string[];
  readonly editableFields: readonly string[];
  readonly readOnlyFields: readonly string[];
  readonly hiddenFields: readonly string[];
}

export function compileAdminViewModel(
  metadata: CrudAdminMetadata,
  options: {
    readonly installationId: string;
    readonly applicationId: string;
    readonly tenantId: string;
    readonly principalId: string;
    readonly locale: "ar" | "en";
    readonly readableFields: readonly string[];
    readonly writableFields: readonly string[];
  },
): CompiledAdminView {
  const readable = new Set(options.readableFields);
  const writable = new Set(options.writableFields);
  const visibleColumns = metadata.columns.filter((c) => readable.has(c));
  const editableFields = metadata.fields
    .filter((f) => f.editable && readable.has(f.id) && writable.has(f.id))
    .map((f) => f.id);
  const readOnlyFields = metadata.fields
    .filter((f) => readable.has(f.id) && (!f.editable || !writable.has(f.id)))
    .map((f) => f.id);
  const hiddenFields = metadata.fields.filter((f) => !readable.has(f.id)).map((f) => f.id);

  // Tenant-safe SSR cache key: isolated by installation, application, tenant, principal, and locale.
  const cacheKey = [
    options.installationId,
    options.applicationId,
    options.tenantId,
    options.principalId,
    metadata.resourceId,
    options.locale,
  ].join(":");

  return Object.freeze({
    resourceId: metadata.resourceId,
    locale: options.locale,
    dir: options.locale === "ar" ? "rtl" : "ltr",
    cacheKey,
    visibleColumns: Object.freeze(visibleColumns),
    editableFields: Object.freeze(editableFields),
    readOnlyFields: Object.freeze(readOnlyFields),
    hiddenFields: Object.freeze(hiddenFields),
  });
}
