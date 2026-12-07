import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  findDueScheduledPosts: vi.fn(),
  publishPost: vi.fn(),
  findDueScheduledPages: vi.fn(),
  publishPage: vi.fn(),
  deleteTrafficEventsBefore: vi.fn(),
}));

vi.mock("@vibress/posts", () => ({
  DrizzlePostRepository: class {},
  PostsService: class {
    findDueScheduledPosts = mocks.findDueScheduledPosts;
    publishPost = mocks.publishPost;
  },
}));

vi.mock("@vibress/pages", () => ({
  DrizzlePageRepository: class {},
  PagesService: class {
    findDueScheduledPages = mocks.findDueScheduledPages;
    publishPage = mocks.publishPage;
  },
}));

vi.mock("@vibress/revisions", () => ({
  DrizzleRevisionRepository: class {},
  RevisionsService: class {},
}));

vi.mock("@vibress/authors", () => ({
  DrizzleAuthorRepository: class {},
}));

vi.mock("@vibress/audit", () => ({
  DrizzleAuditRepository: class {},
}));

vi.mock("@vibress/analytics", () => ({
  DrizzleAnalyticsRepository: class {
    deleteTrafficEventsBefore = mocks.deleteTrafficEventsBefore;
  },
  TRAFFIC_EVENT_NAMES: ["post.view", "page.view"],
}));

import { ContentSchedulerWorker } from "../src/scheduler";
import { AnalyticsRetentionSweeper } from "../src/processors/analytics-retention";
import { createStaticRecoveryFence } from "@vibress/security";

describe("Worker scheduler graceful drain & recovery fencing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("awaits in-flight ContentSchedulerWorker sweep on stop() and stops remaining work", async () => {
    let releaseSweep!: () => void;
    const sweepGate = new Promise<void>((resolve) => {
      releaseSweep = resolve;
    });
    mocks.findDueScheduledPosts.mockResolvedValue([
      { id: "post-1", title: "P1", primaryAuthorId: "a1", publicationId: "pub_1" },
      { id: "post-2", title: "P2", primaryAuthorId: "a1", publicationId: "pub_1" },
    ]);
    mocks.findDueScheduledPages.mockResolvedValue([]);
    mocks.publishPost.mockImplementation(async () => {
      await sweepGate;
      return {};
    });

    const worker = new ContentSchedulerWorker();
    const sweepPromise = worker.runReconciliationSweep();
    await new Promise((r) => setTimeout(r, 15));

    let stopped = false;
    const stopPromise = worker.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(stopped).toBe(false);

    releaseSweep();
    await stopPromise;
    await sweepPromise;

    expect(stopped).toBe(true);
    // Second post is skipped because stopRequested was set before iterating to post-2
    expect(mocks.publishPost).toHaveBeenCalledTimes(1);
    expect(mocks.findDueScheduledPages).not.toHaveBeenCalled();
  });

  it("skips ContentSchedulerWorker sweep when recoveryFence is fenced", async () => {
    const fencedWorker = new ContentSchedulerWorker(
      createStaticRecoveryFence(false, "PROTOCOL_FENCED", "FENCED"),
    );
    const result = await fencedWorker.runReconciliationSweep();
    expect(result).toEqual({ publishedPostsCount: 0, publishedPagesCount: 0 });
    expect(mocks.findDueScheduledPosts).not.toHaveBeenCalled();
  });

  it("awaits in-flight AnalyticsRetentionSweeper sweep on stop()", async () => {
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    mocks.deleteTrafficEventsBefore.mockImplementation(async () => {
      await deleteGate;
      return 3;
    });

    const sweeper = new AnalyticsRetentionSweeper(90);
    const sweepPromise = sweeper.runSweep();
    await new Promise((r) => setTimeout(r, 15));

    let stopped = false;
    const stopPromise = sweeper.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(stopped).toBe(false);

    releaseDelete();
    await stopPromise;
    await sweepPromise;
    expect(stopped).toBe(true);
  });
});
