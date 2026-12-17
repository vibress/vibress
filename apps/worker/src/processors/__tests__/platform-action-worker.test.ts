// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  asApplicationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import {
  createWorkerEnvelope,
  type MembershipRecord,
  type ScopedTransaction,
  type TenantUnitOfWorkRunner,
  type VerifiedScope,
} from "@vibress/tenancy";
import { RollingUpgradeCompatibilityGuard } from "../rolling-upgrade-guard";

type CapturedProcessor = (job: { id?: string; data: unknown }) => Promise<void>;

let capturedProcessor: CapturedProcessor | null = null;
const mockWorkerClose = vi.fn(async () => undefined);
const mockWorkerOn = vi.fn();

vi.mock("@vibress/queue", () => {
  class MockWorker {
    constructor(_queueName: string, processor: CapturedProcessor) {
      capturedProcessor = processor;
    }
    on = mockWorkerOn;
    close = mockWorkerClose;
  }
  return {
    Worker: MockWorker,
    QUEUE_NAMES: { PLATFORM_ACTIONS: "vibress-platform-actions" },
    getBullMqRedisConnection: () => ({ host: "127.0.0.1", port: 6379 }),
    getQueueIsolationOptions: () => ({ prefix: "vibress-test" }),
  };
});

import {
  PlatformActionWorker,
  createPlatformActionWorkerFromEnv,
} from "../platform-action-worker";

const SECRET = "test-platform-action-signing-secret-32chars";
const APP_ID = "crm-app";
const INSTALL_ID = "inst-worker-1";
const TENANT_ID = "tenant-alpha";
const PRINCIPAL_ID = "principal-worker-1";

function makeFakeUnitOfWork(): {
  unitOfWork: TenantUnitOfWorkRunner;
  claimedReceipts: Map<
    string,
    {
      payload_digest: string;
      principal_id: string;
      job_type: string;
      schema_revision: string;
    }
  >;
} {
  const claimedReceipts = new Map<
    string,
    {
      payload_digest: string;
      principal_id: string;
      job_type: string;
      schema_revision: string;
    }
  >();
  const unitOfWork: TenantUnitOfWorkRunner = {
    async run<T>(
      scope: VerifiedScope,
      work: (transaction: ScopedTransaction) => Promise<T>,
    ): Promise<T> {
      const tx: ScopedTransaction = {
        scope,
        markRollbackOnly: () => undefined,
        async query<TRow = unknown>(sql: string, params: readonly unknown[] = []) {
          if (sql.includes("INSERT INTO") && sql.includes("ON CONFLICT")) {
            const key = `${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
            if (claimedReceipts.has(key)) {
              return { rows: [] as TRow[], rowCount: 0 };
            }
            const record = {
              principal_id: String(params[4] ?? ""),
              job_type: String(params[5] ?? ""),
              schema_revision: String(params[6] ?? ""),
              payload_digest: String(params[7] ?? ""),
            };
            claimedReceipts.set(key, record);
            return {
              rows: [{ payload_digest: record.payload_digest }] as unknown as TRow[],
              rowCount: 1,
            };
          }
          if (sql.includes("SELECT") && sql.includes("payload_digest")) {
            const key = `${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
            const existing = claimedReceipts.get(key);
            return {
              rows: (existing ? [existing] : []) as unknown as TRow[],
              rowCount: existing ? 1 : 0,
            };
          }
          return { rows: [] as TRow[], rowCount: 0 };
        },
      };
      return work(tx);
    },
  };
  return { unitOfWork, claimedReceipts };
}

function makeBaseWorkerOptions(overrides: Record<string, unknown> = {}) {
  const { unitOfWork } = makeFakeUnitOfWork();
  const principal: VerifiedPrincipal = {
    id: asPrincipalId(PRINCIPAL_ID),
    kind: "staff",
    applicationId: asApplicationId(APP_ID),
    tenantIds: [asTenantId(TENANT_ID)],
    roles: ["ops"],
    permissions: ["crm.sync"],
  };
  const membership: MembershipRecord = {
    applicationId: asApplicationId(APP_ID),
    tenantId: asTenantId(TENANT_ID),
    principalId: asPrincipalId(PRINCIPAL_ID),
    active: true,
    roles: ["ops"],
    permissions: ["crm.sync"],
  };
  const handler = vi.fn(async () => undefined);
  return {
    handler,
    options: {
      verification: {
        secret: SECRET,
        expectedApplicationId: APP_ID,
        expectedInstallationId: INSTALL_ID,
        get now() {
          return Date.now();
        },
      },
      principals: {
        resolve: vi.fn(async () => principal),
      },
      memberships: {
        resolve: vi.fn(async () => membership),
      },
      unitOfWork,
      handlers: { "crm.sync": handler },
      policyVersion: "v1",
      installationId: INSTALL_ID,
      assertCurrentAuthority: vi.fn(async () => undefined),
      ...overrides,
    },
  };
}

describe("PlatformActionWorker lifecycle & wiring (M02-E08 / M06-E04 / M06-E08)", () => {
  beforeEach(() => {
    capturedProcessor = null;
    vi.clearAllMocks();
  });

  it("returns null in standard self-hosted / Stripe-free mode when PLATFORM_ACTION_SIGNING_SECRET is unset", () => {
    const fakePool = {
      connect: vi.fn(),
      query: vi.fn(),
    };
    const worker = createPlatformActionWorkerFromEnv({
      env: {},
      pool: fakePool,
      recoveryFence: { assertWritable: async () => undefined },
    });
    expect(worker).toBeNull();
  });

  it("fails closed when PLATFORM_ACTION_SIGNING_SECRET is set without application/installation IDs", () => {
    const fakePool = {
      connect: vi.fn(),
      query: vi.fn(),
    };
    expect(() =>
      createPlatformActionWorkerFromEnv({
        env: { PLATFORM_ACTION_SIGNING_SECRET: SECRET },
        pool: fakePool,
        recoveryFence: { assertWritable: async () => undefined },
      }),
    ).toThrow(/PLATFORM_ACTION_WORKER_MISCONFIGURED/);
  });

  it("creates a ready worker when env config is complete and manages start/isReady/stop cleanly", async () => {
    const fakePool = {
      connect: vi.fn(),
      query: vi.fn(),
    };
    const worker = createPlatformActionWorkerFromEnv({
      env: {
        PLATFORM_ACTION_SIGNING_SECRET: SECRET,
        PLATFORM_APPLICATION_ID: APP_ID,
        PLATFORM_INSTALLATION_ID: INSTALL_ID,
      },
      pool: fakePool,
      recoveryFence: { assertWritable: async () => undefined },
      expectedDatabaseRole: "vibress_runtime",
    });

    expect(worker).not.toBeNull();
    expect(worker!.isRunning()).toBe(false);
    expect(worker!.isReady()).toBe(false);

    await worker!.start();
    expect(worker!.isRunning()).toBe(true);
    expect(worker!.isReady()).toBe(true);
    expect(capturedProcessor).toBeTypeOf("function");

    await worker!.stop();
    expect(mockWorkerClose).toHaveBeenCalledTimes(1);
    expect(worker!.isRunning()).toBe(false);
    expect(worker!.isReady()).toBe(false);
  });

  it("enforces recovery fence fail-closed before executing any job", async () => {
    const assertWorkerFence = vi.fn(async () => {
      throw new Error("RECOVERY_FENCE_BLOCKED");
    });
    const { handler, options } = makeBaseWorkerOptions({ assertWorkerFence });
    const worker = new PlatformActionWorker(options);
    await worker.start();

    const envelope = createWorkerEnvelope(
      {
        applicationId: APP_ID,
        installationId: INSTALL_ID,
        tenantId: TENANT_ID,
        principalId: PRINCIPAL_ID,
        jobType: "crm.sync",
        schemaRevision: "1",
        nonce: "nonce-fence-1",
        issuedAt: Date.now(),
        payload: { recordId: "r1" },
      },
      SECRET,
    );

    await expect(capturedProcessor!({ id: "job-1", data: { envelope } })).rejects.toThrow(
      /RECOVERY_FENCE_BLOCKED/,
    );
    expect(assertWorkerFence).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
    await worker.stop();
  });

  it("enforces rolling upgrade compatibility guard before executing incompatible contract versions", async () => {
    const rollingUpgradeGuard = new RollingUpgradeCompatibilityGuard({
      workerContractVersion: 1,
    });
    const { handler, options } = makeBaseWorkerOptions({ rollingUpgradeGuard });
    const worker = new PlatformActionWorker(options);
    await worker.start();

    const envelope = createWorkerEnvelope(
      {
        applicationId: APP_ID,
        installationId: INSTALL_ID,
        tenantId: TENANT_ID,
        principalId: PRINCIPAL_ID,
        jobType: "crm.sync",
        schemaRevision: "1",
        nonce: "nonce-upgrade-1",
        issuedAt: Date.now(),
        payload: { recordId: "r1" },
      },
      SECRET,
    );

    await expect(
      capturedProcessor!({ id: "job-v2", data: { envelope, contractVersion: 2 } }),
    ).rejects.toThrow(/refuses job contract v2/i);
    expect(handler).not.toHaveBeenCalled();
    await worker.stop();
  });

  it("rejects forged envelopes fail-closed and executes valid signed envelopes", async () => {
    const { handler, options } = makeBaseWorkerOptions();
    const worker = new PlatformActionWorker(options);
    await worker.start();

    const forgedEnvelope = createWorkerEnvelope(
      {
        applicationId: APP_ID,
        installationId: INSTALL_ID,
        tenantId: TENANT_ID,
        principalId: PRINCIPAL_ID,
        jobType: "crm.sync",
        schemaRevision: "1",
        nonce: "nonce-forged-1",
        issuedAt: Date.now(),
        payload: { recordId: "r1" },
      },
      "wrong-signing-secret",
    );

    await expect(
      capturedProcessor!({ id: "job-forged", data: { envelope: forgedEnvelope } }),
    ).rejects.toThrow(/signature/i);
    expect(handler).not.toHaveBeenCalled();

    const validEnvelope = createWorkerEnvelope(
      {
        applicationId: APP_ID,
        installationId: INSTALL_ID,
        tenantId: TENANT_ID,
        principalId: PRINCIPAL_ID,
        jobType: "crm.sync",
        schemaRevision: "1",
        nonce: "nonce-valid-1",
        issuedAt: Date.now(),
        payload: { recordId: "r1" },
      },
      SECRET,
    );

    await capturedProcessor!({ id: "job-valid", data: { envelope: validEnvelope } });
    expect(handler).toHaveBeenCalledTimes(1);

    // Duplicate delivery with same signed envelope converges on receipt without re-running handler
    await capturedProcessor!({ id: "job-valid-dup", data: { envelope: validEnvelope } });
    expect(handler).toHaveBeenCalledTimes(1);
    await worker.stop();
  });
});
