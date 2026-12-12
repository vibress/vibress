import {
  Queue,
  QUEUE_NAMES,
  enqueueTraced,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
} from "@vibress/queue";
import {
  OutboxDispatcherWorker,
  OutboxRelay,
  parseEventEnvelope,
  type OutboxRecoveryFence,
} from "@vibress/events";
import { getConfig } from "@vibress/config";
import { withSpan, withRemoteTraceContext } from "@vibress/observability";

export { OutboxDispatcherWorker };

interface OutboxSearchJob {
  scope?: "publication" | "system";
  publicationId?: string;
  op: "upsert" | "remove";
  doc?: {
    entityType: string;
    entityId: string;
    title?: string;
    slug?: string;
    publicationId?: string;
  };
  entityType?: string;
  entityId?: string;
  traceparent?: string;
}

/**
 * Default relay: maps outbox rows to vibress-search queue jobs, mirroring the
 * legacy in-process relay in apps/api/src/async-bridge.ts so the two delivery
 * modes emit identical queue payloads. The relay span continues the trace of
 * the process that wrote the outbox row (traceId is propagated via the
 * envelope) and forwards it into the queue job metadata.
 */
const defaultSearchRelay: OutboxRelay = {
  async deliver(row) {
    const envelope = parseEventEnvelope(row.payload);
    const traceCtx =
      envelope.trace &&
      typeof envelope.trace.traceId === "string" &&
      typeof envelope.trace.spanId === "string"
        ? { traceId: envelope.trace.traceId, spanId: envelope.trace.spanId }
        : undefined;
    return withRemoteTraceContext(traceCtx, () =>
      withSpan(
        "outbox.relay.deliver",
        async () => {
          const payload = envelope.payload as {
            postId: string;
            title?: string;
            slug?: string;
            publicationId?: string;
          };
          const pubId = payload.publicationId || "pub_default";
          const queue = getRelayQueue();
          switch (row.eventType) {
            case "post.published":
              await enqueueTraced(
                queue,
                "index",
                {
                  scope: "publication",
                  publicationId: pubId,
                  op: "upsert",
                  doc: {
                    entityType: "post",
                    entityId: payload.postId,
                    title: payload.title || "",
                    slug: payload.slug || "",
                    publicationId: pubId,
                  },
                },
                { jobId: row.id },
              );
              return;
            case "post.unpublished":
            case "post.deleted":
              await enqueueTraced(
                queue,
                "remove",
                {
                  scope: "publication",
                  publicationId: pubId,
                  op: "remove",
                  entityType: "post",
                  entityId: payload.postId,
                },
                { jobId: row.id },
              );
              return;
            case "m03.resource.created":
            case "m03.resource.updated": {
              const resPayload = envelope.payload as {
                installationId: string;
                applicationId: string;
                tenantId: string;
                resourceId: string;
                recordId: string;
                code: string;
                versionToken: string;
              };
              await enqueueTraced(
                queue,
                "index",
                {
                  scope: "publication",
                  publicationId: `${resPayload.installationId}:${resPayload.applicationId}:${resPayload.tenantId}`,
                  op: "upsert",
                  doc: {
                    entityType: resPayload.resourceId,
                    entityId: resPayload.recordId,
                    title: resPayload.code,
                    slug: resPayload.versionToken,
                    publicationId: resPayload.tenantId,
                  },
                },
                { jobId: row.id },
              );
              return;
            }
            case "m03.resource.deleted": {
              const resPayload = envelope.payload as {
                installationId: string;
                applicationId: string;
                tenantId: string;
                resourceId: string;
                recordId: string;
              };
              await enqueueTraced(
                queue,
                "remove",
                {
                  scope: "publication",
                  publicationId: `${resPayload.installationId}:${resPayload.applicationId}:${resPayload.tenantId}`,
                  op: "remove",
                  entityType: resPayload.resourceId,
                  entityId: resPayload.recordId,
                },
                { jobId: row.id },
              );
              return;
            }
            default:
              // Unknown event types are delivered to no queue; consumers treat
              // these as no-ops and the row is marked published.
              return;
          }
        },
        {
          eventType: row.eventType,
          outboxId: row.id,
          ...(envelope.trace
            ? { "vibress.trace_id": envelope.trace.traceId }
            : {}),
        },
      ),
    );
  },
};

/** Dispatcher bound to the search-queue relay used in production. */
export function createDefaultOutboxDispatcher(
  recoveryFenceOrOptions?:
    | OutboxRecoveryFence
    | {
        readonly recoveryFence?: OutboxRecoveryFence;
        readonly assertWorkerFence?: () => Promise<void>;
      },
): OutboxDispatcherWorker {
  const config = getConfig();
  const recoveryFence =
    recoveryFenceOrOptions && "assertWritable" in recoveryFenceOrOptions
      ? recoveryFenceOrOptions
      : recoveryFenceOrOptions?.recoveryFence;
  const assertWorkerFence =
    recoveryFenceOrOptions && !("assertWritable" in recoveryFenceOrOptions)
      ? recoveryFenceOrOptions.assertWorkerFence
      : undefined;
  return new OutboxDispatcherWorker(undefined, defaultSearchRelay, {
    publishedRetentionDays: config.outbox.publishedRetentionDays,
    failedRetentionDays: config.outbox.failedRetentionDays,
    ...(recoveryFence ? { recoveryFence } : {}),
    ...(assertWorkerFence ? { assertWorkerFence } : {}),
  });
}

let relayQueue: Queue<OutboxSearchJob> | null = null;

function getRelayQueue(): Queue<OutboxSearchJob> {
  if (!relayQueue) {
    relayQueue = new Queue<OutboxSearchJob>(QUEUE_NAMES.SEARCH, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
      defaultJobOptions: {
        attempts: 3,
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    });
  }
  return relayQueue;
}

/** Closes the cached default outbox search relay BullMQ queue if created. */
export async function closeDefaultOutboxRelayQueue(): Promise<void> {
  if (relayQueue) {
    await relayQueue.close();
    relayQueue = null;
  }
}
