export interface VisualFieldIr {
  readonly id: string;
  readonly label: string;
  readonly kind: "text" | "number" | "money" | "date" | "select";
  readonly required: boolean;
}

export interface VisualTableColumnIr {
  readonly field: string;
  readonly label: string;
  readonly sortable?: boolean;
  readonly filterable?: boolean;
}

export interface VisualTableIr {
  readonly id: string;
  readonly resourceId: string;
  readonly columns: readonly VisualTableColumnIr[];
  readonly defaultPageSize: number;
}

export interface VisualDashboardWidgetIr {
  readonly id: string;
  readonly title: string;
  readonly resourceId: string;
  readonly aggregation: "count" | "sum";
  readonly field?: string;
}

export interface VisualActionBindingIr {
  readonly id: string;
  readonly resourceId: string;
  readonly trigger: "submit" | "click" | "row-action";
  readonly operation: "create" | "update" | "custom";
  readonly requiredPermission: string;
}

export interface VisualPageIr {
  readonly id: string;
  readonly route: string;
  readonly locale: "ar" | "en";
  readonly dir: "rtl" | "ltr";
  readonly developerOwned: boolean;
  readonly bindings: readonly string[];
  readonly layout?: "single-column" | "two-column" | "sidebar-detail" | "responsive-grid";
  readonly keyboardNavOrder?: readonly string[];
}

export interface VisualAppIr {
  readonly irVersion: 1;
  readonly studioDocumentVersion: 1;
  readonly appId: string;
  readonly forms: readonly { readonly id: string; readonly fields: readonly VisualFieldIr[] }[];
  readonly pages: readonly VisualPageIr[];
  readonly tables?: readonly VisualTableIr[];
  readonly widgets?: readonly VisualDashboardWidgetIr[];
  readonly actions?: readonly VisualActionBindingIr[];
}

export class VisualBuilderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VisualBuilderError";
  }
}

export function syncVisualWithCode(
  current: VisualAppIr,
  incoming: VisualAppIr,
): VisualAppIr {
  const existingById = new Map(current.pages.map((p) => [p.id, p]));
  const mergedPages = incoming.pages.map((page) => {
    const prev = existingById.get(page.id);
    if (prev?.developerOwned) {
      // Preserve developer-owned custom code pages across visual-to-code syncs.
      return prev;
    }
    return page;
  });
  // A visual client may omit a developer-owned page, not delete its code route.
  const incomingIds = new Set(incoming.pages.map((page) => page.id));
  for (const previous of current.pages) {
    if (previous.developerOwned && !incomingIds.has(previous.id)) mergedPages.push(previous);
  }
  const routes = new Set<string>();
  for (const page of mergedPages) {
    const key = JSON.stringify([page.locale, page.route]);
    if (routes.has(key)) throw new VisualBuilderError("duplicate visual page route");
    routes.add(key);
  }
  return Object.freeze({
    ...incoming,
    pages: Object.freeze(mergedPages),
  });
}

export function assertVisualAccessibilityAndRtl(ir: VisualAppIr): void {
  for (const form of ir.forms) {
    for (const field of form.fields) {
      if (!field.label || field.label.trim() === "") {
        throw new VisualBuilderError(`form ${form.id} field ${field.id} missing accessible label`);
      }
    }
  }
  for (const page of ir.pages) {
    const expectedDir = page.locale === "ar" ? "rtl" : "ltr";
    if (page.dir !== expectedDir) {
      throw new VisualBuilderError(
        `page ${page.id} locale ${page.locale} requires dir=${expectedDir}`,
      );
    }
  }
}

export function buildIsolatedPreviewConfig(appId: string, origin: string) {
  return Object.freeze({
    appId,
    sandbox: "allow-scripts",
    csp: "default-src 'self'; connect-src 'none'; frame-ancestors 'self'",
    origin,
    injectProductionSecrets: false as const,
  });
}

/**
 * M09-E03: Executes authorized filtering, sorting, and pagination over resource rows
 * strictly projecting declared VisualTableIr columns.
 */
export function queryVisualTableRows<T extends Readonly<Record<string, unknown>>>(
  table: VisualTableIr,
  rows: readonly T[],
  options: {
    readonly authorizedFields: ReadonlySet<string>;
    readonly filterText?: string;
    readonly sortBy?: string;
    readonly sortDir?: "asc" | "desc";
    readonly page?: number;
    readonly pageSize?: number;
  },
): { readonly rows: readonly Readonly<Record<string, unknown>>[]; readonly total: number; readonly page: number; readonly pageSize: number } {
  const allowedCols = table.columns.filter((c) => options.authorizedFields.has(c.field));
  const filterLower = options.filterText?.trim().toLowerCase() ?? "";

  let filtered = rows.filter((row) => {
    if (!filterLower) return true;
    return allowedCols.some((col) => {
      if (!col.filterable) return false;
      const val = row[col.field];
      return val !== undefined && val !== null && String(val).toLowerCase().includes(filterLower);
    });
  });

  if (options.sortBy) {
    const sortCol = allowedCols.find((c) => c.field === options.sortBy && c.sortable);
    if (!sortCol) {
      throw new VisualBuilderError(`field ${options.sortBy} is not sortable or unauthorized`);
    }
    const dir = options.sortDir === "desc" ? -1 : 1;
    const key = sortCol.field;
    filtered = [...filtered].sort((a, b) => {
      const av = String(a[key] ?? "");
      const bv = String(b[key] ?? "");
      return av.localeCompare(bv) * dir;
    });
  }

  const pageSize = Math.max(1, Math.min(100, options.pageSize ?? table.defaultPageSize));
  const page = Math.max(1, options.page ?? 1);
  const start = (page - 1) * pageSize;
  const paged = filtered.slice(start, start + pageSize).map((row) => {
    const projected: Record<string, unknown> = {};
    for (const col of allowedCols) projected[col.field] = row[col.field];
    return Object.freeze(projected);
  });

  return Object.freeze({
    rows: Object.freeze(paged),
    total: filtered.length,
    page,
    pageSize,
  });
}

/**
 * M09-E05: Executes a visual action binding with fail-closed permission and tenant checks.
 */
export function executeVisualActionBinding<TResult>(
  binding: VisualActionBindingIr,
  context: { readonly tenantId: string; readonly permissions: readonly string[] },
  payload: Readonly<Record<string, unknown>>,
  handler: (safePayload: Readonly<Record<string, unknown>>) => TResult,
): TResult {
  if (!context.permissions.includes(binding.requiredPermission)) {
    throw new VisualBuilderError(`FORBIDDEN: missing permission ${binding.requiredPermission}`);
  }
  if (typeof payload.tenantId === "string" && payload.tenantId !== context.tenantId) {
    throw new VisualBuilderError("TENANT_ESCAPE_BLOCKED: cross-tenant action payload rejected");
  }
  return handler({ ...payload, tenantId: context.tenantId });
}

/**
 * M09-E04: Serializes and validates VisualAppIr for save/reload and import/export workflows.
 */
export function serializeVisualAppIr(ir: VisualAppIr): string {
  assertVisualAccessibilityAndRtl(ir);
  return JSON.stringify(ir, null, 2);
}

export function importVisualAppIr(jsonText: string): VisualAppIr {
  const parsed = JSON.parse(jsonText) as VisualAppIr;
  if (!parsed || parsed.irVersion !== 1 || typeof parsed.appId !== "string" || !Array.isArray(parsed.pages)) {
    throw new VisualBuilderError("invalid VisualAppIr import payload");
  }
  assertVisualAccessibilityAndRtl(parsed);
  return Object.freeze(parsed);
}

/**
 * M09-E07: Optimistic concurrency collaboration merge with conflict recovery
 * and developer-owned page preservation.
 */
export function applyVisualCollaborationEdit(input: {
  readonly baseIr: VisualAppIr;
  readonly baseEpoch: number;
  readonly expectedEpoch: number;
  readonly incomingIr: VisualAppIr;
}): { readonly status: "APPLIED" | "CONFLICT_RECOVERABLE"; readonly epoch: number; readonly ir: VisualAppIr } {
  const merged = syncVisualWithCode(input.baseIr, input.incomingIr);
  assertVisualAccessibilityAndRtl(merged);
  if (input.expectedEpoch !== input.baseEpoch) {
    return Object.freeze({
      status: "CONFLICT_RECOVERABLE" as const,
      epoch: input.baseEpoch,
      ir: input.baseIr,
    });
  }
  return Object.freeze({
    status: "APPLIED" as const,
    epoch: input.baseEpoch + 1,
    ir: merged,
  });
}
