import {
  Queue,
  Worker,
  QUEUE_NAMES,
  WebhookDeliveryJob,
  enqueueTraced,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
  assertJobScope,
} from "@vibress/queue";
import { WebhooksService, DrizzleWebhookRepository } from "@vibress/webhooks";
import type { RecoveryFenceChecker } from "@vibress/security";
import { tracedProcessor } from "./trace-helper";

const WEBHOOK_QUEUE_NAME = QUEUE_NAMES.WEBHOOK_DELIVERY;

class BullMqDispatcher {
  private queue: Queue<WebhookDeliveryJob> | null = null;

  private getQueue(): Queue<WebhookDeliveryJob> {
    if (!this.queue) {
      this.queue = new Queue<WebhookDeliveryJob>(WEBHOOK_QUEUE_NAME, {
        connection: getBullMqRedisConnection(),
        ...getQueueIsolationOptions(),
        defaultJobOptions: {
          attempts: 1, // retries handled by the domain (bounded, backoff)
          removeOnComplete: 500,
          removeOnFail: 1000,
        },
      });
    }
    return this.queue;
  }

  async enqueue(deliveryId: string, endpointId: string, publicationId?: string): Promise<void> {
    const pubId = publicationId || "pub_default";
    await enqueueTraced(
      this.getQueue(),
      "deliver",
      {
        scope: "publication",
        publicationId: pubId,
        deliveryId,
        endpointId,
      },
      {
        jobId: `delivery-${deliveryId}`,
        removeOnComplete: true,
        removeOnFail: 1000,
      },
    );
  }

  async close(): Promise<void> {
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }
}

export class WebhookDeliveryWorker {
  private worker: Worker<WebhookDeliveryJob> | null = null;
  private ready = false;
  private webhooksService: WebhooksService;
  private dispatcher = new BullMqDispatcher();

  constructor(private readonly recoveryFence?: RecoveryFenceChecker) {
    const repo = new DrizzleWebhookRepository();
    this.webhooksService = new WebhooksService(repo, {
      enqueue: (deliveryId, endpointId, publicationId) =>
        this.dispatcher.enqueue(deliveryId, endpointId, publicationId),
    });
  }

  async start(): Promise<void> {
    this.worker = new Worker<WebhookDeliveryJob>(
      WEBHOOK_QUEUE_NAME,
      tracedProcessor("worker.job.webhook-delivery", async (job) => {
        if (this.recoveryFence) {
          await this.recoveryFence.assertWritable();
        }
        assertJobScope(job.data);
        await this.webhooksService.deliver(job.data.deliveryId);
      }),
      {
        connection: getBullMqRedisConnection(),
        ...getQueueIsolationOptions(),
        concurrency: 4,
      },
    );
    this.worker.on("failed", (job, err) => {
      console.error(
        `[WebhookWorker] Delivery job ${job?.id} failed:`,
        err.message,
      );
    });
    this.worker.on("completed", (job) => {
      console.log(`[WebhookWorker] Delivery job ${job.id} completed`);
    });
    this.worker.on("ready", () => {
      this.ready = true;
    });
    this.worker.on("error", () => {
      this.ready = false;
    });
    await this.worker.waitUntilReady();
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  async stop(): Promise<void> {
    this.ready = false;
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    await this.dispatcher.close();
  }
}
