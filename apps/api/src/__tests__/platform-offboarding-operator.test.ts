import { describe, expect, it, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import type { OffboardingDbPool, OffboardingS3ClientLike } from "@vibress/tenancy";

const mockResolveSession = vi.fn();
const mockResolveStaffPublicationContext = vi.fn();

vi.mock("../services", () => ({
  authService: {
    resolveSession: (...args: unknown[]) => mockResolveSession(...args),
  },
  workspaceService: {
    resolveStaffPublicationContext: (...args: unknown[]) =>
      mockResolveStaffPublicationContext(...args),
  },
}));

import { adminOffboardingOperatorRoutes } from "../routes/platform-offboarding-operator";
import { COOKIE_NAME } from "../middleware/auth";

interface StoredJob {
  id: string;
  installation_id: string;
  application_id: string;
  tenant_id: string;
  requested_by: string;
  status: string;
  legal_hold: boolean;
  export_manifest_digest: string | null;
  surfaces_json: unknown;
  journal_entries_json: unknown;
  legal_hold_release_json: unknown;
  backup_erasure_claim: string;
  created_at: string;
  updated_at: string;
}

class InMemoryOffboardingPool implements OffboardingDbPool {
  readonly jobs = new Map<string, StoredJob>();
  readonly tombstones = new Map<string, { digest: string; reason: string }>();
  readonly deleteSqlCalls: string[] = [];

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<{ readonly rows: readonly TRow[] }> {
    if (sql.startsWith("DELETE FROM")) {
      this.deleteSqlCalls.push(sql);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT COUNT")) {
      return { rows: [{ count: 2 }] as unknown as TRow[] };
    }
    if (sql.includes("SELECT digest FROM platform_tenant_tombstones")) {
      const key = `${params[0]}|${params[1]}|${params[2]}`;
      const found = this.tombstones.get(key);
      return { rows: (found ? [{ digest: found.digest }] : []) as unknown as TRow[] };
    }
    if (sql.includes("SELECT installation_id, application_id, tenant_id, reason, digest")) {
      const rows = [...this.tombstones.entries()].map(([k, v]) => {
        const [installation_id, application_id, tenant_id] = k.split("|");
        return {
          installation_id,
          application_id,
          tenant_id,
          reason: v.reason,
          digest: v.digest,
          backup_erasure_claim: "NOT_CLAIMED",
          offboarded_at: new Date().toISOString(),
        };
      });
      return { rows: rows as unknown as TRow[] };
    }
    if (sql.includes("FROM platform_tenant_offboarding_jobs") && sql.includes("legal_hold = true")) {
      const key = `offboard:${params[0]}:${params[1]}:${params[2]}`;
      const row = this.jobs.get(key);
      return {
        rows: (row?.legal_hold ? [{ legal_hold: true }] : []) as unknown as TRow[],
      };
    }
    if (sql.includes("FROM platform_tenant_offboarding_jobs") && sql.includes("WHERE id = $1")) {
      const row = this.jobs.get(String(params[0]));
      return { rows: (row ? [{ ...row }] : []) as unknown as TRow[] };
    }
    if (sql.includes("FROM platform_tenant_offboarding_jobs")) {
      const tenantId = String(params[0]);
      const matching = [...this.jobs.values()].filter((j) => j.tenant_id === tenantId);
      return { rows: matching as unknown as TRow[] };
    }
    if (sql.includes("INSERT INTO platform_tenant_offboarding_jobs")) {
      const id = String(params[0]);
      const existing = this.jobs.get(id);
      const release =
        params[10] === null || params[10] === undefined
          ? (existing?.legal_hold_release_json ?? null)
          : JSON.parse(String(params[10]));
      this.jobs.set(id, {
        id,
        installation_id: String(params[1]),
        application_id: String(params[2]),
        tenant_id: String(params[3]),
        requested_by: String(params[4]),
        status: String(params[5]),
        legal_hold: params[6] === true,
        export_manifest_digest: String(params[7]),
        surfaces_json: JSON.parse(String(params[8])),
        journal_entries_json: JSON.parse(String(params[9])),
        legal_hold_release_json: release,
        backup_erasure_claim: "NOT_CLAIMED",
        created_at: existing?.created_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return { rows: [] };
    }
    if (sql.includes("UPDATE platform_tenant_offboarding_jobs")) {
      const row = this.jobs.get(String(params[0]));
      if (row) {
        row.status = String(params[1]);
        row.journal_entries_json = JSON.parse(String(params[2]));
      }
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO platform_tenant_tombstones")) {
      const key = `${params[0]}|${params[1]}|${params[2]}`;
      if (!this.tombstones.has(key)) {
        this.tombstones.set(key, { reason: String(params[3]), digest: String(params[4]) });
      }
      return { rows: [] };
    }
    return { rows: [] };
  }

  async connect() {
    return {
      query: <TRow = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
        this.query<TRow>(sql, params),
      release: () => undefined,
    };
  }
}

async function buildTestApp(options: {
  pool: InMemoryOffboardingPool;
  allowDestructiveOffboarding?: boolean;
  validateScope?: (pubId: string, appId?: string, instId?: string) => Promise<boolean>;
  s3Client?: OffboardingS3ClientLike;
}) {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(adminOffboardingOperatorRoutes, {
    prefix: "/api/admin/v1",
    pool: options.pool,
    allowDestructiveOffboarding: options.allowDestructiveOffboarding ?? false,
    validateScope: options.validateScope ?? (async () => true),
    ...(options.s3Client ? { s3Client: options.s3Client } : {}),
  });
  await app.ready();
  return app;
}

function mockOperatorSession(options?: {
  roles?: string[];
  permissions?: string[];
  publicationId?: string;
}) {
  mockResolveSession.mockResolvedValue({
    user: { id: "staff-op-1", email: "op@vibress.test" },
    roles: options?.roles ?? ["owner"],
    permissions: options?.permissions ?? ["system.read", "system.manage", "plugins.manage"],
  });
  mockResolveStaffPublicationContext.mockResolvedValue({
    publicationId: options?.publicationId ?? "tenant-alpha",
    workspaceId: "ws-1",
    actorId: "staff-op-1",
    actorType: "staff",
    role: "owner",
    isSystemOperation: false,
  });
}

describe("adminOffboardingOperatorRoutes (M02-E11)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthenticated requests with 401", async () => {
    const pool = new InMemoryOffboardingPool();
    const app = await buildTestApp({ pool });

    const getRes = await app.inject({
      method: "GET",
      url: "/api/admin/v1/system/offboarding/jobs",
    });
    expect(getRes.statusCode).toBe(401);

    const postRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "tenant cancellation",
      },
    });
    expect(postRes.statusCode).toBe(401);
    await app.close();
  });

  it("rejects authenticated users missing required permissions with 403", async () => {
    const pool = new InMemoryOffboardingPool();
    mockOperatorSession({ roles: ["editor"], permissions: ["posts.read"] });
    const app = await buildTestApp({ pool });

    const getRes = await app.inject({
      method: "GET",
      url: "/api/admin/v1/system/offboarding/jobs",
      headers: { authorization: "Bearer test-token" },
    });
    expect(getRes.statusCode).toBe(403);

    const postRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "tenant cancellation",
      },
    });
    expect(postRes.statusCode).toBe(403);
    await app.close();
  });

  it("rejects cookie-authenticated mutations with an invalid Origin header (403)", async () => {
    const pool = new InMemoryOffboardingPool();
    mockOperatorSession();
    const app = await buildTestApp({ pool });

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      cookies: { [COOKIE_NAME]: "cookie-token" },
      headers: { origin: "https://evil.example.com" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "tenant cancellation",
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().errors[0].code).toBe("INVALID_ORIGIN");
    await app.close();
  });

  it("supports dry-run planning and read-only status/journal inspection with NOT_CLAIMED", async () => {
    const pool = new InMemoryOffboardingPool();
    mockOperatorSession();
    const app = await buildTestApp({ pool });

    const execRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "scheduled dry run",
        surfaces: ["POSTGRES", "QUEUE", "BACKUPS"],
      },
    });
    expect(execRes.statusCode).toBe(200);
    const execBody = execRes.json();
    expect(execBody.result.status).toBe("DRY_RUN");
    expect(execBody.result.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(execBody.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(pool.deleteSqlCalls).toHaveLength(0);

    const listRes = await app.inject({
      method: "GET",
      url: "/api/admin/v1/system/offboarding/jobs",
      headers: { authorization: "Bearer test-token" },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(listBody.jobs).toHaveLength(1);
    expect(listBody.jobs[0].status).toBe("DRY_RUN");
    await app.close();
  });

  it("fails closed on destructive execution when config flag is disabled (403)", async () => {
    const pool = new InMemoryOffboardingPool();
    mockOperatorSession();
    const app = await buildTestApp({ pool, allowDestructiveOffboarding: false });

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "tenant offboarding",
        executeDestructive: true,
        destructiveReason: "approved ticket-42",
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().errors[0].code).toBe("DESTRUCTIVE_OFFBOARDING_DISABLED");
    expect(res.json().backupErasureClaim).toBe("NOT_CLAIMED");
    expect(pool.deleteSqlCalls).toHaveLength(0);
    await app.close();
  });

  it("blocks destructive deletion with 409 when legal hold is active (caller or persisted)", async () => {
    const pool = new InMemoryOffboardingPool();
    mockOperatorSession();
    const app = await buildTestApp({ pool, allowDestructiveOffboarding: true });

    // Caller-asserted legal hold
    const callerHoldRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "legal matter",
        legalHold: true,
        executeDestructive: true,
        destructiveReason: "approved ticket-42",
      },
    });
    expect(callerHoldRes.statusCode).toBe(409);
    expect(callerHoldRes.json().errors[0].code).toBe("LEGAL_HOLD_ACTIVE");

    // Persist a legal hold via dry-run, then attempt destructive execution with legalHold=false
    const holdDryRun = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "litigation hold",
        legalHold: true,
      },
    });
    expect(holdDryRun.statusCode).toBe(200);
    expect(holdDryRun.json().result.status).toBe("BLOCKED_LEGAL_HOLD");

    const bypassAttempt = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "attempt destructive while held",
        legalHold: false,
        executeDestructive: true,
        destructiveReason: "ticket-99",
      },
    });
    expect(bypassAttempt.statusCode).toBe(409);
    expect(bypassAttempt.json().errors[0].code).toBe("LEGAL_HOLD_ACTIVE");
    expect(bypassAttempt.json().backupErasureClaim).toBe("NOT_CLAIMED");
    expect(pool.deleteSqlCalls).toHaveLength(0);
    await app.close();
  });

  it("rejects cross-tenant S3 prefix traversal attempts with 400", async () => {
    const pool = new InMemoryOffboardingPool();
    mockOperatorSession();
    const app = await buildTestApp({ pool, allowDestructiveOffboarding: true });

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "malicious prefix",
        s3Prefix: "tenants/tenant-alpha/../tenant-beta/",
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().errors[0].code).toBe("INVALID_S3_PREFIX");
    await app.close();
  });

  it("executes authorized destructive offboarding when explicitly enabled and returns NOT_CLAIMED", async () => {
    const pool = new InMemoryOffboardingPool();
    mockOperatorSession();
    const app = await buildTestApp({ pool, allowDestructiveOffboarding: true });

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/v1/system/offboarding/execute",
      headers: { authorization: "Bearer test-token" },
      payload: {
        applicationId: "crm-app",
        installationId: "inst-1",
        reason: "customer requested erasure",
        surfaces: ["POSTGRES", "QUEUE", "BACKUPS"],
        executeDestructive: true,
        destructiveReason: "ticket-123 approved by legal",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.result.status).toBe("BACKUP_RETENTION_PENDING");
    expect(body.result.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(body.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(body.result.tombstoneDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(pool.deleteSqlCalls.length).toBeGreaterThan(0);
    await app.close();
  });
});
