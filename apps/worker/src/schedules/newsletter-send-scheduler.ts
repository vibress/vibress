import {
  DrizzleNewsletterRepository,
  DrizzleSendRepository,
  NewslettersService,
  DrizzleNewsletterPreferenceRepository,
  BillingAwareMemberAudienceRepository,
} from "@vibress/newsletters";
import { DrizzleMemberRepository } from "@vibress/members";
import { DrizzleSubscriptionRepository } from "@vibress/subscriptions";
import {
  DrizzleEmailRecipientRepository,
  DrizzleEmailSuppressionRepository,
} from "@vibress/email";
import { getEmailQueue } from "../queues/email-queue";
import { getConfig } from "@vibress/config";

const BATCH_SIZE = 25;
const appConfig = getConfig();

/**
 * Durable scheduled-send scheduler: polls the database for due sends and
 * enqueues their delivery batches. Restart-safe — scheduled sends survive
 * worker restarts because the schedule lives in the database.
 */
export class NewsletterSendSchedulerWorker {
  private sendRepo = new DrizzleSendRepository();
  private recipientRepo = new DrizzleEmailRecipientRepository();
  private suppressionRepo = new DrizzleEmailSuppressionRepository();
  private newslettersService = new NewslettersService({
    newsletterRepo: new DrizzleNewsletterRepository(),
    preferenceRepo: new DrizzleNewsletterPreferenceRepository(),
    sendRepo: this.sendRepo,
    audienceRepo: new BillingAwareMemberAudienceRepository(
      new DrizzleMemberRepository(),
      new DrizzleSubscriptionRepository(),
    ),
    isMemberSuppressed: (email, publicationId) =>
      this.suppressionRepo.isSuppressed(email, publicationId),
    unsubscribeSecret:
      appConfig.newsletters.unsubscribeSecret || "dev-unsub-secret",
    portalUrl: appConfig.site.portalUrl,
  });
  private intervalTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private stopRequested = false;
  private activeSweep: Promise<{ started: number }> | null = null;

  constructor(
    private readonly recoveryFence?: {
      check(): Promise<{ readonly writable: boolean }>;
    },
  ) {}

  async startSendAndEnqueue(
    sendId: string,
  ): Promise<{ recipientCount: number; batchCount: number }> {
    const { recipientCount } = await this.newslettersService.startSend(
      sendId,
      async (rows) => {
        return this.recipientRepo.createMany(
          rows.map((r) => ({ ...r, sendId })),
        );
      },
    );
    if (recipientCount === 0) {
      await this.newslettersService.completeSend(sendId);
      return { recipientCount: 0, batchCount: 0 };
    }

    const send = await this.sendRepo.findById(sendId);
    if (!send) {
      throw new Error(`Send not found: ${sendId}`);
    }
    const pubId = send.publicationId;

    const queue = getEmailQueue();
    const pending = await this.recipientRepo.findPending(
      sendId,
      recipientCount,
    );
    const batches: string[][] = [];
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      batches.push(pending.slice(i, i + BATCH_SIZE).map((r) => r.id));
    }

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      await queue.add(
        "deliver",
        {
          scope: "publication",
          publicationId: pubId,
          sendId,
          recipientIds: batch,
        },
        {
          jobId: `send-${sendId}-batch-${i}`,
          removeOnComplete: true,
          removeOnFail: 1000,
        },
      );
    }
    return { recipientCount, batchCount: batches.length };
  }

  async runReconciliationSweep(): Promise<{ started: number }> {
    if (this.activeSweep) {
      return this.activeSweep;
    }
    if (this.stopRequested) {
      return { started: 0 };
    }
    this.activeSweep = this.executeReconciliationSweep().finally(() => {
      this.activeSweep = null;
    });
    return this.activeSweep;
  }

  private async executeReconciliationSweep(): Promise<{ started: number }> {
    if (this.recoveryFence) {
      const status = await this.recoveryFence.check();
      if (!status.writable) {
        return { started: 0 };
      }
    }
    const now = new Date();
    const due = await this.sendRepo.findDueScheduled(now, 20);
    let started = 0;
    for (const send of due) {
      if (this.stopRequested) break;
      try {
        // Guard against races: atomically claim due send in the database
        const claimed = await this.sendRepo.claimDueScheduled(send.id, now);
        if (!claimed) continue;

        await this.startSendAndEnqueue(send.id);
        started++;
        console.log(
          `[SendScheduler] Started scheduled send ${send.id} ("${send.subject}")`,
        );
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "scheduler failure";
        console.error(
          `[SendScheduler] Failed to start send ${send.id}:`,
          message,
        );
        await this.newslettersService.failSend(send.id, message);
      }
    }
    return { started };
  }

  start(intervalMs = 5000): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.stopRequested = false;
    this.runReconciliationSweep().catch((err) =>
      console.error("[SendScheduler] Initial sweep failed:", err),
    );
    this.intervalTimer = setInterval(() => {
      this.runReconciliationSweep().catch((err) =>
        console.error("[SendScheduler] Sweep error:", err),
      );
    }, intervalMs);
  }

  /** Stops periodic scheduling and awaits any active send reconciliation sweep. */
  async stop(): Promise<void> {
    this.stopRequested = true;
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.isRunning = false;
    if (this.activeSweep) {
      await this.activeSweep;
    }
  }
}
