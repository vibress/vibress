import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  VisualAppIrV1Schema,
  VisualBuilderError,
  VisualBuilderParamsV1Schema,
  VisualBuilderUpdateV1Schema,
  applyVisualCollaborationEdit,
  assertVisualAccessibilityAndRtl,
  type VisualAppIr,
} from "@vibress/api-contracts";

export interface VisualBuilderContext {
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string;
  readonly principalId: string;
  readonly permissions: readonly string[];
}

interface StoredVisualIr {
  epoch: number;
  ir_json: VisualAppIr;
  updated_by: string;
}

// The resolver is an authenticated server-side dependency, never a client-provided scope.
function isVisualIr(value: unknown): value is VisualAppIr {
  return VisualAppIrV1Schema.safeParse(value).success;
}

async function withVisualScope<T>(pool: Pool, ctx: VisualBuilderContext, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('vibress.installation_id', $1, true)", [ctx.installationId]);
    await client.query("SELECT set_config('vibress.application_id', $1, true)", [ctx.applicationId]);
    await client.query("SELECT set_config('vibress.tenant_id', $1, true)", [ctx.tenantId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { destroy = true; }
    throw err;
  } finally {
    client.release(destroy);
  }
}

async function loadVisual(client: PoolClient, ctx: VisualBuilderContext, appId: string, lock: boolean): Promise<StoredVisualIr | undefined> {
  const result = await client.query<StoredVisualIr>(
    `SELECT epoch, ir_json, updated_by FROM platform_visual_app_irs
     WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3 AND app_id = $4${lock ? " FOR UPDATE" : ""}`,
    [ctx.installationId, ctx.applicationId, ctx.tenantId, appId],
  );
  return result.rows[0];
}

function conflict(existing: StoredVisualIr) {
  return { status: "CONFLICT_RECOVERABLE" as const, epoch: existing.epoch, ir: existing.ir_json };
}

export function registerPlatformVisualBuilderRoutes(
  app: FastifyInstance,
  deps: {
    readonly pool: Pool;
    readonly resolveContext?: (headers: Record<string, string | string[] | undefined>) => Promise<VisualBuilderContext | null>;
    readonly resolveRequestContext?: (request: FastifyRequest) => Promise<VisualBuilderContext | null>;
    readonly preHandler?: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
    readonly validateOrigin?: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  },
): void {
  const getContext = async (request: FastifyRequest): Promise<VisualBuilderContext | null> => {
    if (deps.resolveRequestContext) return deps.resolveRequestContext(request);
    if (deps.resolveContext) return deps.resolveContext(request.headers);
    return null;
  };
  const readPreHandler = deps.preHandler ? [deps.preHandler] : [];
  const writePreHandler = [
    ...(deps.preHandler ? [deps.preHandler] : []),
    ...(deps.validateOrigin ? [deps.validateOrigin] : []),
  ];

  app.get("/api/platform/v1/visual-builder/apps/:appId", { preHandler: readPreHandler }, async (request, reply) => {
    const ctx = await getContext(request);
    if (!ctx) return reply.code(401).send({ error: "UNAUTHORIZED" });
    if (!ctx.permissions.includes("visual_builder.read")) return reply.code(403).send({ error: "FORBIDDEN" });
    const params = VisualBuilderParamsV1Schema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "INVALID_VISUAL_IR" });
    const existing = await withVisualScope(deps.pool, ctx, (client) => loadVisual(client, ctx, params.data.appId, false));
    if (!existing) return reply.code(404).send({ error: "NOT_FOUND" });
    return reply.code(200).send(existing);
  });

  app.put("/api/platform/v1/visual-builder/apps/:appId", { preHandler: writePreHandler }, async (request, reply) => {
    const ctx = await getContext(request);
    if (!ctx) return reply.code(401).send({ error: "UNAUTHORIZED" });
    if (!ctx.permissions.includes("visual_builder.write")) return reply.code(403).send({ error: "FORBIDDEN" });
    const params = VisualBuilderParamsV1Schema.safeParse(request.params);
    const parsed = VisualBuilderUpdateV1Schema.safeParse(request.body);
    if (!params.success || !parsed.success || parsed.data.ir.appId !== params.data.appId) {
      return reply.code(400).send({ error: "INVALID_VISUAL_IR" });
    }
    const { appId } = params.data;
    const { ir, expectedEpoch } = parsed.data;
    // Preserve the original typed payload (including unknown extension fields).
    if (!isVisualIr(ir)) return reply.code(400).send({ error: "INVALID_VISUAL_IR" });
    try {
      assertVisualAccessibilityAndRtl(ir);
      const result = await withVisualScope(deps.pool, ctx, async (client) => {
        const existing = await loadVisual(client, ctx, appId, true);
        if (!existing) {
          if (expectedEpoch !== undefined && expectedEpoch !== 0) {
            return { code: 409, body: { status: "CONFLICT_RECOVERABLE", epoch: 0, ir: null } };
          }
          const inserted = await client.query(
            `INSERT INTO platform_visual_app_irs (installation_id, application_id, tenant_id, app_id, epoch, ir_json, updated_by)
             VALUES ($1, $2, $3, $4, 1, $5::jsonb, $6)
             ON CONFLICT (installation_id, application_id, tenant_id, app_id) DO NOTHING`,
            [ctx.installationId, ctx.applicationId, ctx.tenantId, appId, JSON.stringify(ir), ctx.principalId],
          );
          if (inserted.rowCount === 1) return { code: 201, body: { status: "APPLIED", epoch: 1, ir } };
          const winner = await loadVisual(client, ctx, appId, true);
          // Concurrent deletion or insufficient visibility must never permit an overwrite.
          return { code: 409, body: winner ? conflict(winner) : { status: "CONFLICT_RECOVERABLE", epoch: 0, ir: null } };
        }
        if (expectedEpoch === undefined || expectedEpoch !== existing.epoch || existing.epoch === 2147483647) {
          return { code: 409, body: conflict(existing) };
        }
        const collab = applyVisualCollaborationEdit({
          baseIr: existing.ir_json, baseEpoch: existing.epoch, expectedEpoch, incomingIr: ir,
        });
        if (collab.status === "CONFLICT_RECOVERABLE") return { code: 409, body: collab };
        const updated = await client.query(
          `UPDATE platform_visual_app_irs
           SET epoch = $5, ir_json = $6::jsonb, updated_by = $7, updated_at = NOW()
           WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3 AND app_id = $4 AND epoch = $8`,
          [ctx.installationId, ctx.applicationId, ctx.tenantId, appId, collab.epoch, JSON.stringify(collab.ir), ctx.principalId, expectedEpoch],
        );
        if (updated.rowCount !== 1) return { code: 409, body: conflict(existing) };
        return { code: 200, body: collab };
      });
      return reply.code(result.code).send(result.body);
    } catch (err) {
      if (err instanceof VisualBuilderError) {
        return reply.code(400).send({ error: "VISUAL_VALIDATION_ERROR", message: err.message });
      }
      throw err;
    }
  });
}
