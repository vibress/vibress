import { describe, expect, it, vi } from "vitest";
import { OutboxDispatcherWorker } from "../outbox-dispatcher";
import type { OutboxEventRow, OutboxRepository } from "../outbox-repository";

function makeRow(id: string): OutboxEventRow {
  return {
    id,
    eventType: "post.published",
    payload: {
      eventId: id,
      eventType: "post.published",
      occurredAt: new Date().toISOString(),
      publicationId: "pub_alpha",
      payload: { id: "post-1" },
    },
    status: "delivering",
    attempts: 0,
    lastError: null,
    availableAfter: new Date(),
    publishedAt: null,
    leaseOwner: null,
    fenceEpoch: null,
    quarantinedAt: null,
    poisonReason: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe("OutboxDispatcherWorker graceful drain & recovery fence", () => {
  it("awaits an in-flight dispatch cycle on stop() and stops claiming new batches", async () => {
    let releaseDelivery!: () => void;
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    let claimCount = 0;
    const markPublished = vi.fn(async () => undefined);

    const repo: OutboxRepository = {
      insert: vi.fn(),
      claimReady: vi.fn(async () => {
        claimCount += 1;
        return claimCount === 1 ? [makeRow("evt-1")] : [makeRow("evt-2")];
      }),
      markPublished,
      markFailed: vi.fn(async () => undefined),
      reclaimStaleClaims: vi.fn(async () => 0),
      listQuarantined: vi.fn(async () => []),
      requeueQuarantined: vi.fn(async () => null),
      purge: vi.fn(async () => undefined),
    };

    const dispatcher = new OutboxDispatcherWorker(repo, {
      deliver: async () => {
        await deliveryGate;
      },
    });

    const cyclePromise = dispatcher.runDispatchCycle();
    // Wait a tick so claimReady resolves and deliver() is in-flight
    await new Promise((r) => setTimeout(r, 15));

    let stopResolved = false;
    const stopPromise = dispatcher.stop().then(() => {
      stopResolved = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(stopResolved).toBe(false);

    releaseDelivery();
    await stopPromise;
    await cyclePromise;

    expect(stopResolved).toBe(true);
    expect(markPublished).toHaveBeenCalledWith(["evt-1"]);
    // Must not claim a second batch once stopRequested is true
    expect(claimCount).toBe(1);
  });

  it("skips claiming when recoveryFence blocks writes", async () => {
    const claimReady = vi.fn(async () => []);
    const repo: OutboxRepository = {
      insert: vi.fn(),
      claimReady,
      markPublished: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined),
      reclaimStaleClaims: vi.fn(async () => 0),
      listQuarantined: vi.fn(async () => []),
      requeueQuarantined: vi.fn(async () => null),
      purge: vi.fn(async () => undefined),
    };

    const dispatcher = new OutboxDispatcherWorker(
      repo,
      { deliver: vi.fn(async () => undefined) },
      {
        recoveryFence: {
          assertWritable: async () => {
            throw new Error("RECOVERY_FENCED");
          },
        },
      },
    );

    await expect(dispatcher.runDispatchCycle()).rejects.toThrow("RECOVERY_FENCED");
    expect(claimReady).not.toHaveBeenCalled();
  });
});
