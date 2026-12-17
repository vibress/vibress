import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runDurableWorkflow,
  type ListWorkflowRunsOptions,
  type PersistedWorkflowOptions,
  type ScopedStoreContext,
  type WorkflowRunRecord,
  type WorkflowRunResult,
  type WorkflowStep,
} from "@vibress/events";
import {
  registerPlatformWorkflowRoutes,
  type WorkflowStoreLike,
} from "../platform-workflows";

const authState = vi.hoisted(() => ({
  authenticated: true,
  userId: "staff-operator-a",
  publicationId: "tenant-a",
  permissions: new Set<string>(["system.read", "system.manage"]),
  originValid: true,
  scopeValid: true,
}));

vi.mock("../../middleware/auth", () => ({
  requireStaffSession: async (req: FastifyRequest, reply: FastifyReply) => {
    if (!authState.authenticated) {
      return reply.status(401).send({ errors: [{ code: "UNAUTHENTICATED" }] });
    }
    Object.assign(req, {
      user: { id: authState.userId },
      permissions: [...authState.permissions],
      roles: ["owner"],
      publicationContext: {
        publicationId: authState.publicationId,
        workspaceId: "workspace-a",
        role: "owner",
        actorType: "staff",
        isSystemOperation: false,
      },
    });
  },
  requirePermission:
    (permissionKey: string) =>
    async (_req: FastifyRequest, reply: FastifyReply) => {
      if (!authState.permissions.has(permissionKey)) {
        return reply.status(403).send({
          errors: [
            {
              code: "FORBIDDEN",
              message: `Missing permission ${permissionKey}`,
            },
          ],
        });
      }
    },
  validateOrigin: async (req: FastifyRequest, reply: FastifyReply) => {
    if (!authState.originValid || req.headers.origin === "https://evil.example") {
      return reply.status(403).send({
        errors: [{ code: "INVALID_ORIGIN", message: "Invalid request origin" }],
      });
    }
  },
}));

class InMemoryScopedWorkflowStore implements WorkflowStoreLike {
  private readonly runs = new Map<string, WorkflowRunRecord>();

  seed(record: WorkflowRunRecord): void {
    this.runs.set(this.key(record, record.id), record);
  }

  clear(): void {
    this.runs.clear();
  }

  private key(scope: ScopedStoreContext, runId: string): string {
    return `${scope.installationId}:${scope.applicationId}:${scope.tenantId}:${runId}`;
  }

  async listRuns(
    scope: ScopedStoreContext,
    options: ListWorkflowRunsOptions = {},
  ): Promise<WorkflowRunRecord[]> {
    const out: WorkflowRunRecord[] = [];
    for (const run of this.runs.values()) {
      if (
        run.installationId !== scope.installationId ||
        run.applicationId !== scope.applicationId ||
        run.tenantId !== scope.tenantId
      ) {
        continue;
      }
      if (options.status && run.status !== options.status) continue;
      if (options.workflowName && run.workflowName !== options.workflowName) continue;
      out.push(run);
    }
    return out.slice(0, options.limit ?? 50);
  }

  async getRun(
    scope: ScopedStoreContext,
    runId: string,
  ): Promise<WorkflowRunRecord | null> {
    return this.runs.get(this.key(scope, runId)) ?? null;
  }

  async executeRun<TState>(
    identity: {
      readonly runId: string;
      readonly installationId: string;
      readonly applicationId: string;
      readonly tenantId: string;
      readonly workflowName: string;
    },
    initialState: TState,
    steps: readonly WorkflowStep<TState>[],
    options: PersistedWorkflowOptions = {},
  ): Promise<WorkflowRunResult<TState>> {
    const existing = this.runs.get(this.key(identity, identity.runId));
    const checkpointed = new Set<string>(
      existing && existing.status !== "COMPENSATED"
        ? existing.completedSteps
        : [],
    );
    const runner = options.runner ?? runDurableWorkflow;
    const result = await runner(initialState, steps, {
      checkpointedStepIds: checkpointed,
    });
    const record: WorkflowRunRecord = {
      id: identity.runId,
      installationId: identity.installationId,
      applicationId: identity.applicationId,
      tenantId: identity.tenantId,
      workflowName: identity.workflowName,
      status: result.status.toUpperCase(),
      state: result.state,
      completedSteps: result.completedSteps,
      failedStep: result.failedStep ?? null,
      errorMessage: result.error ?? null,
      fenceEpoch: (existing?.fenceEpoch ?? 0) + 1,
      leaseOwner: null,
      leaseUntil: null,
      attemptCount: (existing?.attemptCount ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    this.runs.set(this.key(identity, identity.runId), record);
    return result;
  }
}

describe("M06-E02 Durable Workflow Operator Routes", () => {
  let app: FastifyInstance;
  let store: InMemoryScopedWorkflowStore;
  let failStepTwo = false;

  const baseQuery = "applicationId=app-crm&installationId=inst-1";

  beforeAll(async () => {
    store = new InMemoryScopedWorkflowStore();
    app = Fastify();
    registerPlatformWorkflowRoutes(app, {
      store,
      prefix: "/api/admin/v1",
      validateScope: async () => authState.scopeValid,
      workflows: [
        {
          name: "sync-customer",
          description: "Two-step durable sync workflow",
          steps: [
            {
              id: "fetch",
              run: async (s) => ({ ...s, fetched: true }),
            },
            {
              id: "persist",
              run: async (s) => {
                if (failStepTwo) {
                  throw new Error("downstream unavailable");
                }
                return { ...s, persisted: true };
              },
            },
          ],
        },
      ],
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    authState.authenticated = true;
    authState.userId = "staff-operator-a";
    authState.publicationId = "tenant-a";
    authState.permissions = new Set(["system.read", "system.manage"]);
    authState.originValid = true;
    authState.scopeValid = true;
    failStepTwo = false;
    store.clear();

    store.seed({
      id: "run-tenant-a-1",
      installationId: "inst-1",
      applicationId: "app-crm",
      tenantId: "tenant-a",
      workflowName: "sync-customer",
      status: "DEAD_LETTER",
      state: { fetched: true },
      completedSteps: ["fetch"],
      failedStep: "persist",
      errorMessage: "downstream unavailable",
      fenceEpoch: 1,
      leaseOwner: null,
      leaseUntil: null,
      attemptCount: 1,
      updatedAt: "2026-12-15T00:00:00.000Z",
    });

    store.seed({
      id: "run-tenant-b-secret",
      installationId: "inst-1",
      applicationId: "app-crm",
      tenantId: "tenant-b",
      workflowName: "sync-customer",
      status: "COMPLETED",
      state: { secret: "tenant-b-only" },
      completedSteps: ["fetch", "persist"],
      failedStep: null,
      errorMessage: null,
      fenceEpoch: 1,
      leaseOwner: null,
      leaseUntil: null,
      attemptCount: 1,
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
  });

  it("returns 401 when unauthenticated on all workflow operator endpoints", async () => {
    authState.authenticated = false;
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/admin/v1/system/workflows/runs?${baseQuery}`,
        })
      ).statusCode,
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/admin/v1/system/workflows/runs/run-tenant-a-1?${baseQuery}`,
        })
      ).statusCode,
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/admin/v1/system/workflows/runs",
          payload: {
            workflowName: "sync-customer",
            applicationId: "app-crm",
            installationId: "inst-1",
          },
        })
      ).statusCode,
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/admin/v1/system/workflows/runs/run-tenant-a-1/resume",
          payload: {
            applicationId: "app-crm",
            installationId: "inst-1",
          },
        })
      ).statusCode,
    ).toBe(401);
  });

  it("returns 403 when required permission is missing", async () => {
    authState.permissions = new Set();
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/admin/v1/system/workflows/runs?${baseQuery}`,
        })
      ).statusCode,
    ).toBe(403);

    authState.permissions = new Set(["system.read"]);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/admin/v1/system/workflows/runs",
          payload: {
            workflowName: "sync-customer",
            applicationId: "app-crm",
            installationId: "inst-1",
          },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/admin/v1/system/workflows/runs/run-tenant-a-1/resume",
          payload: {
            applicationId: "app-crm",
            installationId: "inst-1",
          },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("returns 403 when Origin validation fails on mutating workflow endpoints", async () => {
    const triggerRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/workflows/runs",
      headers: { origin: "https://evil.example" },
      payload: {
        workflowName: "sync-customer",
        applicationId: "app-crm",
        installationId: "inst-1",
      },
    });
    expect(triggerRes.statusCode).toBe(403);

    const resumeRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/workflows/runs/run-tenant-a-1/resume",
      headers: { origin: "https://evil.example" },
      payload: {
        applicationId: "app-crm",
        installationId: "inst-1",
      },
    });
    expect(resumeRes.statusCode).toBe(403);
  });

  it("enforces strict tenant-scoped isolation so tenant A cannot list, inspect, or resume tenant B runs", async () => {
    const listRes = await app.inject({
      method: "GET",
      url: `/api/admin/v1/system/workflows/runs?${baseQuery}`,
    });
    expect(listRes.statusCode).toBe(200);
    const runs = listRes.json().runs as WorkflowRunRecord[];
    expect(runs).toHaveLength(1);
    expect(runs[0]?.id).toBe("run-tenant-a-1");

    const crossInspect = await app.inject({
      method: "GET",
      url: `/api/admin/v1/system/workflows/runs/run-tenant-b-secret?${baseQuery}`,
    });
    expect(crossInspect.statusCode).toBe(404);
    expect(JSON.stringify(crossInspect.json())).not.toContain("tenant-b-only");

    const crossResume = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/workflows/runs/run-tenant-b-secret/resume",
      payload: {
        applicationId: "app-crm",
        installationId: "inst-1",
      },
    });
    expect(crossResume.statusCode).toBe(404);
  });

  it("rejects unverified installation scope with 403", async () => {
    authState.scopeValid = false;
    const res = await app.inject({
      method: "GET",
      url: `/api/admin/v1/system/workflows/runs?${baseQuery}`,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().errors[0]?.code).toBe("WORKFLOW_SCOPE_FORBIDDEN");
  });

  it("inspects run steps, triggers registered workflows, rejects unknown workflows, and resumes from checkpoint", async () => {
    const inspectRes = await app.inject({
      method: "GET",
      url: `/api/admin/v1/system/workflows/runs/run-tenant-a-1?${baseQuery}`,
    });
    expect(inspectRes.statusCode).toBe(200);
    expect(inspectRes.headers["cache-control"]).toBe("private, no-store");
    expect(inspectRes.json().steps).toEqual([
      { id: "fetch", status: "completed" },
      { id: "persist", status: "failed" },
    ]);

    // Resume failed run from checkpoint
    const resumeRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/workflows/runs/run-tenant-a-1/resume",
      payload: {
        applicationId: "app-crm",
        installationId: "inst-1",
      },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json().result).toMatchObject({
      status: "completed",
      completedSteps: ["fetch", "persist"],
      state: { fetched: true, persisted: true },
    });

    // Cannot resume already completed run
    const resumeAgain = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/workflows/runs/run-tenant-a-1/resume",
      payload: {
        applicationId: "app-crm",
        installationId: "inst-1",
      },
    });
    expect(resumeAgain.statusCode).toBe(409);

    // Trigger a new registered workflow run
    const triggerRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/workflows/runs",
      payload: {
        workflowName: "sync-customer",
        applicationId: "app-crm",
        installationId: "inst-1",
        runId: "run-tenant-a-new",
        input: { customerId: "cust-42" },
      },
    });
    expect(triggerRes.statusCode).toBe(200);
    expect(triggerRes.json()).toMatchObject({
      runId: "run-tenant-a-new",
      workflowName: "sync-customer",
      result: {
        status: "completed",
        completedSteps: ["fetch", "persist"],
        state: { customerId: "cust-42", fetched: true, persisted: true },
      },
    });

    // Reject unregistered workflow name
    const unknownRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/workflows/runs",
      payload: {
        workflowName: "arbitrary-unregistered-workflow",
        applicationId: "app-crm",
        installationId: "inst-1",
      },
    });
    expect(unknownRes.statusCode).toBe(404);
    expect(unknownRes.json().errors[0]?.code).toBe("WORKFLOW_NOT_REGISTERED");
  });
});
