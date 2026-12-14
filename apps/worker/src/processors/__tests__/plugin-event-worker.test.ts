import { describe, expect, it, vi } from "vitest";
import type { Plugin } from "@vibress/plugins";
import {
  PluginWorkerEventJobSchema,
  type PluginWorkerEventJob,
} from "@vibress/api-contracts";
import {
  PluginEventWorker, processTrustedPluginEvent, processAdmittedPluginEvent,
  createTrustedWorkerPluginHost, relayClaimedPluginEvent, type PluginEventExecution,
} from "../plugin-event-worker";

const DIGEST = "a".repeat(64);
const EVENT_ID = "8aeb87e2-e61b-40e3-a201-edba8e1cd090";

function plugin(overrides: Partial<Plugin> = {}): Plugin {
  return {
    id: "plugin-row-a",
    manifestId: "hello-public",
    name: "Hello Public",
    description: null,
    version: "1.0.0",
    vibressApiVersion: "1.0.0",
    entrypoint: "dist/index.mjs",
    capabilities: ["events.subscribe"],
    hooks: ["post.published"],
    settingsSchema: {},
    status: "active",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function event(overrides: Partial<PluginWorkerEventJob> = {}): PluginWorkerEventJob {
  return {
    schemaVersion: 1,
    scope: "publication",
    publicationId: "publication-a",
    pluginId: "plugin-row-a",
    manifestId: "hello-public",
    pluginVersion: "1.0.0",
    artifactSha256: DIGEST,
    eventId: EVENT_ID,
    eventName: "post.published",
    payload: { count: 1 },
    ...overrides,
  };
}

function execution(options: {
  installed?: Plugin | null;
  fingerprints?: ReadonlyMap<string, string>;
  enabled?: boolean;
  failure?: Error;
} = {}) {
  const handler: PluginEventExecution = {
    getPlugin: vi.fn(async () => options.installed === undefined ? plugin() : options.installed),
    approvedDigests: vi.fn(async () => options.fingerprints ??
      new Map([["hello-public", DIGEST]])),
    isPublicationEnabled: vi.fn(async () => options.enabled !== false),
    dispatchEvent: vi.fn(async () => {
      if (options.failure) throw options.failure;
    }),
  };
  return handler;
}

describe("EXT-401 publication-scoped durable event worker", () => {
  it("forwards the release pin through the Worker Host's pre-import boundary", async () => {
    const loadModule = vi.fn(async (_plugin: Plugin, _key?: string) => null);
    const listTrustedFingerprints = vi.fn(async () =>
      new Map([["hello-public", DIGEST]]));
    const verifyExecutionAdmission = vi.fn(async () => undefined);
    const host = createTrustedWorkerPluginHost({
      loadModule, listTrustedFingerprints, verifyExecutionAdmission,
    });
    const expectedReleaseKey = JSON.stringify([
      "plugin-row-a", "1.0.0", "dist/index.mjs", DIGEST,
    ]);
    const installed = plugin();
    await host.loadModule(installed, expectedReleaseKey);
    expect(loadModule).toHaveBeenCalledOnce();
    expect(loadModule).toHaveBeenCalledWith(installed, expectedReleaseKey);
    expect(host.requiresPublicationEnablement?.(installed)).toBe(true);
    await expect(host.getOperatorAdminFingerprints?.()).resolves.toEqual(
      new Map([["hello-public", DIGEST]]),
    );
    expect(listTrustedFingerprints).toHaveBeenCalledOnce();
  });

  it("records a successful Redis publish before marking the durable receipt queued", async () => {
    const calls: string[] = [];
    const ledger = {
      markQueued: vi.fn(async () => { calls.push("queued"); }),
      returnPending: vi.fn(async () => { calls.push("pending"); }),
    };
    const publish = vi.fn(async () => { calls.push("redis"); });
    const job = { id: "plugin-" + DIGEST, envelope: event() };
    await expect(relayClaimedPluginEvent(job, ledger, publish))
      .resolves.toBe("enqueued");
    expect(calls).toEqual(["redis", "queued"]);
    expect(ledger.returnPending).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith(job);
  });

  it("returns an unsent durable receipt for retry if Redis publishing fails", async () => {
    const ledger = {
      markQueued: vi.fn(async () => undefined),
      returnPending: vi.fn(async () => undefined),
    };
    const publish = vi.fn(async () => { throw new Error("private Redis connection"); });
    const job = { id: "plugin-" + DIGEST, envelope: event() };
    await expect(relayClaimedPluginEvent(job, ledger, publish))
      .resolves.toBe("retry");
    expect(ledger.returnPending).toHaveBeenCalledWith(job.id);
    expect(ledger.markQueued).not.toHaveBeenCalled();
  });

  it("keeps a dispatch lease if PostgreSQL fails after Redis accepted the job", async () => {
    const ledger = {
      markQueued: vi.fn(async () => { throw new Error("private DB connection"); }),
      returnPending: vi.fn(async () => undefined),
    };
    const publish = vi.fn(async () => undefined);
    const job = { id: "plugin-" + DIGEST, envelope: event() };
    await expect(relayClaimedPluginEvent(job, ledger, publish))
      .rejects.toThrow("private DB connection");
    expect(publish).toHaveBeenCalledOnce();
    expect(ledger.returnPending).not.toHaveBeenCalled();
  });

  it("does not hide a failed PostgreSQL return-to-pending update", async () => {
    const ledger = {
      markQueued: vi.fn(async () => undefined),
      returnPending: vi.fn(async () => { throw new Error("DB unavailable"); }),
    };
    const publish = vi.fn(async () => { throw new Error("Redis unavailable"); });
    await expect(relayClaimedPluginEvent({
      id: "plugin-" + DIGEST, envelope: event(),
    }, ledger, publish)).rejects.toThrow("DB unavailable");
    expect(ledger.markQueued).not.toHaveBeenCalled();
  });

  it("fails readiness until the trusted event consumer is started", () => {
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_LOCKFILE", "/operator/approved.json");
    try {
      expect(new PluginEventWorker().isReady()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not require a plugin consumer in bundled-only installations", () => {
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_LOCKFILE", "");
    try {
      expect(new PluginEventWorker().isReady()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects signed worker mode without a mounted trusted release", async () => {
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_LOCKFILE", "");
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_REQUIRE_SIGNATURE", "1");
    try {
      const worker = new PluginEventWorker();
      expect(worker.isReady()).toBe(false);
      await expect(worker.start()).rejects.toThrow(/mount required/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never executes Redis messages without an exact PostgreSQL admission", async () => {
    const h = execution();
    const receipts = {
      isAdmitted: vi.fn(async () => false),
      finalize: vi.fn(async () => undefined),
    };
    const id = "plugin-" + "f".repeat(64);
    await expect(processAdmittedPluginEvent(event(), id, receipts, h))
      .resolves.toBe("unadmitted");
    expect(receipts.isAdmitted).not.toHaveBeenCalled();
    await expect(processAdmittedPluginEvent(event(), undefined, receipts, h))
      .resolves.toBe("unadmitted");
    expect(h.dispatchEvent).not.toHaveBeenCalled();
    expect(receipts.finalize).not.toHaveBeenCalled();
  });

  it("finalizes only verified successful or retired deliveries", async () => {
    const { pluginEventJobId } = await import("@vibress/plugins");
    const id = pluginEventJobId(event());
    const receipts = {
      isAdmitted: vi.fn(async () => true),
      finalize: vi.fn(async () => undefined),
    };
    const good = execution();
    await expect(processAdmittedPluginEvent(event(), id, receipts, good))
      .resolves.toBe("executed");
    expect(receipts.finalize).toHaveBeenCalledWith(id, "executed");

    const revoked = execution({ enabled: false });
    await expect(processAdmittedPluginEvent(event(), id, receipts, revoked))
      .resolves.toBe("retired");
    expect(receipts.finalize).toHaveBeenCalledWith(id, "retired");

    const broken = execution({ failure: new Error("downstream unavailable") });
    await expect(processAdmittedPluginEvent(event(), id, receipts, broken))
      .rejects.toThrow("downstream unavailable");
    expect(receipts.finalize).toHaveBeenCalledTimes(2);
  });

  it("executes an approved, active and explicitly enabled release with host scope", async () => {
    const h = execution();
    await expect(processTrustedPluginEvent(event(), h)).resolves.toBe("executed");
    expect(h.dispatchEvent).toHaveBeenCalledOnce();
    expect(h.dispatchEvent).toHaveBeenCalledWith(
      "plugin-row-a", "post.published",
      { count: 1, publicationId: "publication-a" }, "publication-a",
    );
  });

  it("rejects forged or oversized envelopes before any repository access", async () => {
    for (const bad of [
      { ...event(), scope: "system" },
      { ...event(), publicationId: "" },
      { ...event(), payload: { secret: { nested: true } } },
      { ...event(), payload: Object.fromEntries(Array.from({ length: 25 },
        (_, i) => ["field" + i, "value"])) },
      { ...event(), eventName: "constructor..prototype" },
      { ...event(), pluginId: "plugin-row-b" , extra: true },
    ]) {
      const h = execution();
      await expect(processTrustedPluginEvent(bad, h)).rejects.toThrow();
      expect(h.getPlugin).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["missing plugin", { installed: null }],
    ["inactive plugin", { installed: plugin({ status: "inactive" }) }],
    ["different version", { installed: plugin({ version: "2.0.0" }) }],
    ["renamed manifest", { installed: plugin({ manifestId: "other" }) }],
    ["revoked capability", { installed: plugin({ capabilities: [] }) }],
    ["undeclared hook", { installed: plugin({ hooks: [] }) }],
    ["publication disabled", { enabled: false }],
  ] as const)("retires %s without executing old events", async (_caseName, options) => {
    const h = execution(options);
    await expect(processTrustedPluginEvent(event(), h)).resolves.toBe("retired");
    expect(h.dispatchEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["missing on this replica", new Map<string, string>()],
    ["different on this replica", new Map([["hello-public", "b".repeat(64)]])],
  ])("keeps admitted events retryable when the worker release is %s", async (
    _caseName, fingerprints,
  ) => {
    const { pluginEventJobId } = await import("@vibress/plugins");
    const id = pluginEventJobId(event());
    const receipts = {
      isAdmitted: vi.fn(async () => true),
      finalize: vi.fn(async () => undefined),
    };
    const h = execution({ fingerprints });
    await expect(processAdmittedPluginEvent(event(), id, receipts, h))
      .rejects.toThrow("PLUGIN_WORKER_RELEASE_MISMATCH");
    expect(receipts.finalize).not.toHaveBeenCalled();
    expect(h.dispatchEvent).not.toHaveBeenCalled();
  });

  it("does not finalize an admitted event when the Host requires a new replica", async () => {
    const { pluginEventJobId } = await import("@vibress/plugins");
    const id = pluginEventJobId(event());
    const receipts = {
      isAdmitted: vi.fn(async () => true),
      finalize: vi.fn(async () => undefined),
    };
    const host = execution({
      failure: new (await import("@vibress/plugins")).PluginDomainError(
        "PLUGIN_RESTART_REQUIRED", "Plugin release changed; restart this runtime",
      ),
    });
    await expect(processAdmittedPluginEvent(event(), id, receipts, host))
      .rejects.toMatchObject({ code: "PLUGIN_RESTART_REQUIRED" });
    expect(receipts.finalize).not.toHaveBeenCalled();
    expect(host.dispatchEvent).toHaveBeenCalledOnce();
  });

  it("keeps a valid admission pending if approval disappears during dispatch", async () => {
    const { PluginDomainError, pluginEventJobId } = await import("@vibress/plugins");
    const receipts = {
      isAdmitted: vi.fn(async () => true),
      finalize: vi.fn(async () => undefined),
    };
    const h = execution({ failure: new PluginDomainError(
      "PLUGIN_RELEASE_NOT_APPROVED", "Release approval disappeared",
    ) });
    await expect(processAdmittedPluginEvent(
      event(), pluginEventJobId(event()), receipts, h,
    )).rejects.toMatchObject({ code: "PLUGIN_RELEASE_NOT_APPROVED" });
    expect(receipts.finalize).not.toHaveBeenCalled();
  });

  it("retries genuine handler failures through BullMQ rather than swallowing them", async () => {
    const h = execution({ failure: new Error("temporary failure") });
    await expect(processTrustedPluginEvent(event(), h))
      .rejects.toThrow("temporary failure");
  });

  it("rejects malformed event IDs and unexpected payload structure", () => {
    expect(PluginWorkerEventJobSchema.safeParse(event({ eventId: "invalid" })).success).toBe(false);
    expect(PluginWorkerEventJobSchema.safeParse(event({ eventName: "onEvent" })).success).toBe(false);
    expect(PluginWorkerEventJobSchema.safeParse({
      ...event(), payload: { value: Number.POSITIVE_INFINITY },
    }).success).toBe(false);
  });
});
