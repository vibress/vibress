import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  getDb,
  platformInstallations,
  platformInstallationTenantBindings,
} from "@vibress/database";
import {
  PgWorkflowStore,
  WorkflowExecutionError,
  runDurableWorkflow,
  type ListWorkflowRunsOptions,
  type PersistedWorkflowOptions,
  type ScopedStoreContext,
  type WorkflowRunRecord,
  type WorkflowRunResult,
  type WorkflowStep,
} from "@vibress/events";
import {
  requirePermission,
  requireStaffSession,
  validateOrigin,
} from "../middleware/auth";

const ScopeQuerySchema = z.object({
  applicationId: z.string().trim().min(1).max(128),
  installationId: z.string().trim().min(1).max(128),
});

const ListRunsQuerySchema = ScopeQuerySchema.extend({
  status: z
    .enum(["RUNNING", "COMPLETED", "COMPENSATED", "DEAD_LETTER"])
    .optional(),
  workflowName: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const TriggerWorkflowBodySchema = z.object({
  workflowName: z.string().trim().min(1).max(128),
  applicationId: z.string().trim().min(1).max(128),
  installationId: z.string().trim().min(1).max(128),
  runId: z.string().trim().min(1).max(128).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
});

const ResumeWorkflowBodySchema = z.object({
  applicationId: z.string().trim().min(1).max(128),
  installationId: z.string().trim().min(1).max(128),
  expectedFenceEpoch: z.number().int().min(1).optional(),
});

export interface RegisteredWorkflowDefinition<
  TState extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly name: string;
  readonly description?: string;
  readonly steps: readonly WorkflowStep<TState>[];
  readonly initialState?: (input: Record<string, unknown>) => TState;
}

export interface WorkflowStoreLike {
  listRuns(
    scope: ScopedStoreContext,
    options?: ListWorkflowRunsOptions,
  ): Promise<WorkflowRunRecord[]>;
  getRun(
    scope: ScopedStoreContext,
    runId: string,
  ): Promise<WorkflowRunRecord | null>;
  executeRun<TState>(
    identity: {
      readonly runId: string;
      readonly installationId: string;
      readonly applicationId: string;
      readonly tenantId: string;
      readonly workflowName: string;
    },
    initialState: TState,
    steps: readonly WorkflowStep<TState>[],
    options?: PersistedWorkflowOptions,
  ): Promise<WorkflowRunResult<TState>>;
}

export interface PlatformWorkflowRoutesOptions {
  readonly pool?: Pool;
  readonly store?: WorkflowStoreLike;
  readonly prefix?: string;
  readonly workflows?: readonly RegisteredWorkflowDefinition[];
  readonly validateScope?: (
    publicationId: string,
    applicationId: string,
    installationId: string,
  ) => Promise<boolean>;
}

async function defaultValidateInstallationScope(
  publicationId: string,
  applicationId: string,
  installationId: string,
): Promise<boolean> {
  const rows = await getDb()
    .select({ id: platformInstallationTenantBindings.id })
    .from(platformInstallationTenantBindings)
    .innerJoin(
      platformInstallations,
      and(
        eq(
          platformInstallations.id,
          platformInstallationTenantBindings.installationId,
        ),
        eq(
          platformInstallations.applicationId,
          platformInstallationTenantBindings.applicationId,
        ),
      ),
    )
    .where(
      and(
        eq(platformInstallationTenantBindings.installationId, installationId),
        eq(platformInstallationTenantBindings.applicationId, applicationId),
        eq(platformInstallationTenantBindings.tenantId, publicationId),
        isNull(platformInstallationTenantBindings.revokedAt),
      ),
    )
    .limit(1);
  return rows.length === 1;
}

function buildStepStatuses(
  run: WorkflowRunRecord,
  definition?: RegisteredWorkflowDefinition,
): readonly { readonly id: string; readonly status: "completed" | "failed" | "pending" }[] {
  const completed = new Set(run.completedSteps);
  if (definition) {
    return definition.steps.map((step) => ({
      id: step.id,
      status:
        run.failedStep === step.id
          ? "failed"
          : completed.has(step.id)
            ? "completed"
            : "pending",
    }));
  }
  const entries: { readonly id: string; readonly status: "completed" | "failed" | "pending" }[] =
    run.completedSteps.map((id) => ({ id, status: "completed" }));
  if (run.failedStep && !completed.has(run.failedStep)) {
    entries.push({ id: run.failedStep, status: "failed" });
  }
  return entries;
}

/**
 * Authenticated operator routes for inspecting, triggering, and resuming
 * PostgreSQL-backed durable workflows (M06-E02).
 */
export function registerPlatformWorkflowRoutes(
  fastify: FastifyInstance,
  options: PlatformWorkflowRoutesOptions,
): void {
  const store: WorkflowStoreLike | null =
    options.store ??
    (options.pool
      ? new PgWorkflowStore(options.pool, { runner: runDurableWorkflow })
      : null);

  if (!store) {
    throw new Error(
      "registerPlatformWorkflowRoutes requires either options.store or options.pool",
    );
  }

  const validateScope =
    options.validateScope ?? defaultValidateInstallationScope;
  const registry = new Map<string, RegisteredWorkflowDefinition>(
    (options.workflows ?? []).map((wf) => [wf.name, wf]),
  );

  fastify.register(
    async (instance) => {
      instance.get("/system/workflows/runs", {
        preHandler: [requireStaffSession, requirePermission("system.read")],
        handler: async (req, reply) => {
          reply.header("Cache-Control", "private, no-store");
          const publicationId = req.publicationContext?.publicationId?.trim();
          if (!publicationId) {
            return reply.code(403).send({
              errors: [
                {
                  code: "PUBLICATION_CONTEXT_REQUIRED",
                  message: "Authoritative publication context is required",
                  requestId: req.id,
                },
              ],
            });
          }

          const query = ListRunsQuerySchema.safeParse(req.query);
          if (!query.success) {
            return reply.code(400).send({
              errors: [
                {
                  code: "VALIDATION_ERROR",
                  message:
                    "Valid applicationId and installationId query parameters are required",
                  requestId: req.id,
                },
              ],
            });
          }

          const scopeAllowed = await validateScope(
            publicationId,
            query.data.applicationId,
            query.data.installationId,
          );
          if (!scopeAllowed) {
            return reply.code(403).send({
              errors: [
                {
                  code: "WORKFLOW_SCOPE_FORBIDDEN",
                  message:
                    "Application and installation scope could not be verified",
                  requestId: req.id,
                },
              ],
            });
          }

          const runs = await store.listRuns(
            {
              installationId: query.data.installationId,
              applicationId: query.data.applicationId,
              tenantId: publicationId,
            },
            {
              ...(query.data.status ? { status: query.data.status } : {}),
              ...(query.data.workflowName
                ? { workflowName: query.data.workflowName }
                : {}),
              ...(query.data.limit !== undefined
                ? { limit: query.data.limit }
                : {}),
            },
          );

          return reply.status(200).send({ runs });
        },
      });

      instance.get("/system/workflows/runs/:runId", {
        preHandler: [requireStaffSession, requirePermission("system.read")],
        handler: async (req, reply) => {
          reply.header("Cache-Control", "private, no-store");
          const publicationId = req.publicationContext?.publicationId?.trim();
          if (!publicationId) {
            return reply.code(403).send({
              errors: [
                {
                  code: "PUBLICATION_CONTEXT_REQUIRED",
                  message: "Authoritative publication context is required",
                  requestId: req.id,
                },
              ],
            });
          }

          const params = req.params as { runId?: string };
          const runId = params.runId?.trim();
          const query = ScopeQuerySchema.safeParse(req.query);
          if (!runId || !query.success) {
            return reply.code(400).send({
              errors: [
                {
                  code: "VALIDATION_ERROR",
                  message:
                    "Valid runId, applicationId, and installationId are required",
                  requestId: req.id,
                },
              ],
            });
          }

          const scopeAllowed = await validateScope(
            publicationId,
            query.data.applicationId,
            query.data.installationId,
          );
          if (!scopeAllowed) {
            return reply.code(403).send({
              errors: [
                {
                  code: "WORKFLOW_SCOPE_FORBIDDEN",
                  message:
                    "Application and installation scope could not be verified",
                  requestId: req.id,
                },
              ],
            });
          }

          const run = await store.getRun(
            {
              installationId: query.data.installationId,
              applicationId: query.data.applicationId,
              tenantId: publicationId,
            },
            runId,
          );

          if (!run) {
            return reply.code(404).send({
              errors: [
                {
                  code: "WORKFLOW_RUN_NOT_FOUND",
                  message:
                    "Workflow run not found in authoritative tenant scope",
                  requestId: req.id,
                },
              ],
            });
          }

          const definition = registry.get(run.workflowName);
          return reply.status(200).send({
            run,
            steps: buildStepStatuses(run, definition),
          });
        },
      });

      instance.post("/system/workflows/runs", {
        preHandler: [
          requireStaffSession,
          requirePermission("system.manage"),
          validateOrigin,
        ],
        handler: async (req, reply) => {
          reply.header("Cache-Control", "private, no-store");
          const publicationId = req.publicationContext?.publicationId?.trim();
          if (!publicationId) {
            return reply.code(403).send({
              errors: [
                {
                  code: "PUBLICATION_CONTEXT_REQUIRED",
                  message: "Authoritative publication context is required",
                  requestId: req.id,
                },
              ],
            });
          }

          const actor = req.user?.id?.trim();
          if (!actor) {
            return reply.code(401).send({
              errors: [
                {
                  code: "UNAUTHORIZED",
                  message: "Authenticated staff actor is required",
                  requestId: req.id,
                },
              ],
            });
          }

          const body = TriggerWorkflowBodySchema.safeParse(req.body);
          if (!body.success) {
            return reply.code(400).send({
              errors: [
                {
                  code: "VALIDATION_ERROR",
                  message:
                    "Valid workflowName, applicationId, and installationId are required",
                  requestId: req.id,
                },
              ],
            });
          }

          const scopeAllowed = await validateScope(
            publicationId,
            body.data.applicationId,
            body.data.installationId,
          );
          if (!scopeAllowed) {
            return reply.code(403).send({
              errors: [
                {
                  code: "WORKFLOW_SCOPE_FORBIDDEN",
                  message:
                    "Application and installation scope could not be verified",
                  requestId: req.id,
                },
              ],
            });
          }

          const definition = registry.get(body.data.workflowName);
          if (!definition) {
            return reply.code(404).send({
              errors: [
                {
                  code: "WORKFLOW_NOT_REGISTERED",
                  message: "Requested workflow is not registered",
                  requestId: req.id,
                },
              ],
            });
          }

          const runId = body.data.runId ?? randomUUID();
          const rawInput = body.data.input ?? {};
          const initialState = definition.initialState
            ? definition.initialState(rawInput)
            : { ...rawInput };

          try {
            const result = await store.executeRun(
              {
                runId,
                installationId: body.data.installationId,
                applicationId: body.data.applicationId,
                tenantId: publicationId,
                workflowName: definition.name,
              },
              initialState,
              definition.steps,
              {
                leaseOwner: `operator:${actor}`,
                runner: runDurableWorkflow,
              },
            );
            return reply.status(200).send({
              runId,
              workflowName: definition.name,
              result,
            });
          } catch (err: unknown) {
            if (
              err instanceof WorkflowExecutionError &&
              err.code === "WORKFLOW_FENCE_LOST"
            ) {
              return reply.code(409).send({
                errors: [
                  {
                    code: err.code,
                    message: "Workflow run lease or fence conflict",
                    requestId: req.id,
                  },
                ],
              });
            }
            throw err;
          }
        },
      });

      instance.post("/system/workflows/runs/:runId/resume", {
        preHandler: [
          requireStaffSession,
          requirePermission("system.manage"),
          validateOrigin,
        ],
        handler: async (req, reply) => {
          reply.header("Cache-Control", "private, no-store");
          const publicationId = req.publicationContext?.publicationId?.trim();
          if (!publicationId) {
            return reply.code(403).send({
              errors: [
                {
                  code: "PUBLICATION_CONTEXT_REQUIRED",
                  message: "Authoritative publication context is required",
                  requestId: req.id,
                },
              ],
            });
          }

          const actor = req.user?.id?.trim();
          if (!actor) {
            return reply.code(401).send({
              errors: [
                {
                  code: "UNAUTHORIZED",
                  message: "Authenticated staff actor is required",
                  requestId: req.id,
                },
              ],
            });
          }

          const params = req.params as { runId?: string };
          const runId = params.runId?.trim();
          const body = ResumeWorkflowBodySchema.safeParse(req.body);
          if (!runId || !body.success) {
            return reply.code(400).send({
              errors: [
                {
                  code: "VALIDATION_ERROR",
                  message:
                    "Valid runId, applicationId, and installationId are required",
                  requestId: req.id,
                },
              ],
            });
          }

          const scopeAllowed = await validateScope(
            publicationId,
            body.data.applicationId,
            body.data.installationId,
          );
          if (!scopeAllowed) {
            return reply.code(403).send({
              errors: [
                {
                  code: "WORKFLOW_SCOPE_FORBIDDEN",
                  message:
                    "Application and installation scope could not be verified",
                  requestId: req.id,
                },
              ],
            });
          }

          const scope: ScopedStoreContext = {
            installationId: body.data.installationId,
            applicationId: body.data.applicationId,
            tenantId: publicationId,
          };

          const existing = await store.getRun(scope, runId);
          if (!existing) {
            return reply.code(404).send({
              errors: [
                {
                  code: "WORKFLOW_RUN_NOT_FOUND",
                  message:
                    "Workflow run not found in authoritative tenant scope",
                  requestId: req.id,
                },
              ],
            });
          }

          if (existing.status === "COMPLETED") {
            return reply.code(409).send({
              errors: [
                {
                  code: "WORKFLOW_ALREADY_COMPLETED",
                  message: "Completed workflow runs cannot be resumed",
                  requestId: req.id,
                },
              ],
            });
          }

          const definition = registry.get(existing.workflowName);
          if (!definition) {
            return reply.code(404).send({
              errors: [
                {
                  code: "WORKFLOW_NOT_REGISTERED",
                  message: "Workflow definition for this run is not registered",
                  requestId: req.id,
                },
              ],
            });
          }

          const initialState =
            existing.state && typeof existing.state === "object"
              ? (existing.state as Record<string, unknown>)
              : {};

          try {
            const result = await store.executeRun(
              {
                runId: existing.id,
                installationId: scope.installationId,
                applicationId: scope.applicationId,
                tenantId: scope.tenantId,
                workflowName: existing.workflowName,
              },
              initialState,
              definition.steps,
              {
                leaseOwner: `operator:${actor}`,
                expectedFenceEpoch:
                  body.data.expectedFenceEpoch ?? existing.fenceEpoch,
                runner: runDurableWorkflow,
              },
            );
            return reply.status(200).send({
              runId: existing.id,
              workflowName: existing.workflowName,
              result,
            });
          } catch (err: unknown) {
            if (
              err instanceof WorkflowExecutionError &&
              err.code === "WORKFLOW_FENCE_LOST"
            ) {
              return reply.code(409).send({
                errors: [
                  {
                    code: err.code,
                    message: "Workflow run lease or fence conflict",
                    requestId: req.id,
                  },
                ],
              });
            }
            throw err;
          }
        },
      });
    },
    options.prefix ? { prefix: options.prefix } : {},
  );
}
