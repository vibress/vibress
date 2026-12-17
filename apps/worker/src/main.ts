import "./tracing-init.js";
import { getRedisClient, closeRedisClient } from "@vibress/cache";
import { readFileSync } from "node:fs";
import {
  closeDbPool,
  getDbPool,
  verifyRuntimeDeploymentIdentity,
} from "@vibress/database";
import { ContentSchedulerWorker } from "./scheduler";
import { EmailDeliveryWorker } from "./processors/email-delivery-worker";
import { WebhookDeliveryWorker } from "./processors/webhook-delivery-worker";
import { PluginEventWorker } from "./processors/plugin-event-worker";
import { AnalyticsWorker } from "./processors/analytics-worker";
import { AnalyticsRetentionSweeper } from "./processors/analytics-retention";
import { SearchIndexerWorker } from "./processors/search-indexer-worker";
import { WorkerSearchContentSource } from "./processors/search-content-source";
import { NewsletterSendSchedulerWorker } from "./schedules/newsletter-send-scheduler";
import { closeEmailQueue } from "./queues/email-queue";
import {
  closeDefaultOutboxRelayQueue,
  createDefaultOutboxDispatcher,
} from "./processors/outbox-dispatcher";
import { createPlatformActionWorkerFromEnv } from "./processors/platform-action-worker";
import { startMediaUploadRecovery } from "./processors/media-upload-recovery";
import { getConfig } from "@vibress/config";
import { createRecoveryFenceFromEnv } from "@vibress/security";
import { RollingUpgradeCompatibilityGuard } from "./processors/rolling-upgrade-guard";
import {
  createLogger,
  exportMetricsText,
  startEventLoopLagMonitor,
} from "@vibress/observability";
import http from "http";

const connection = getRedisClient();
const config = getConfig();
const appLogger = createLogger("worker", { minLevel: "info" });

// EVENT_DELIVERY_MODE=direct opts into the legacy in-process event relay
// (handled in apps/api); the outbox dispatcher is the durable path (default).
const outboxBroadcastEnabled = config.outbox.deliveryMode !== "direct";

const recoveryFence = createRecoveryFenceFromEnv();
const workerContractVersion = Math.max(
  1,
  Number.parseInt(process.env.PLATFORM_WORKER_CONTRACT_VERSION ?? "1", 10) || 1,
);
const minSupportedJobVersion = Math.max(
  1,
  Math.min(
    workerContractVersion,
    Number.parseInt(process.env.PLATFORM_MIN_SUPPORTED_JOB_VERSION ?? "1", 10) || 1,
  ),
);
const verifierDbUrl = process.env.PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL?.trim();
const deploymentAppManifestPath = process.env.PLATFORM_APPLICATION_MANIFEST_PATH?.trim();
const deploymentInstallationId = process.env.PLATFORM_INSTALLATION_ID?.trim();
const deploymentEnvironment = process.env.PLATFORM_ENVIRONMENT?.trim() || process.env.NODE_ENV || "production";
const deploymentArtifactDigest = process.env.PLATFORM_ARTIFACT_DIGEST?.trim();
const deploymentVerificationRequired =
  process.env.PLATFORM_ROLLOUT_ENFORCE === "true" ||
  Boolean(
    verifierDbUrl ||
      deploymentAppManifestPath ||
      deploymentInstallationId ||
      deploymentArtifactDigest,
  );

const verifyDeployment = deploymentVerificationRequired
  ? async () => {
      if (
        !verifierDbUrl ||
        !deploymentAppManifestPath ||
        !deploymentInstallationId ||
        !deploymentArtifactDigest
      ) {
        throw new Error(
          "ROLLING_UPGRADE_DEPLOYMENT_VERIFIER_REQUIRED: PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL, PLATFORM_APPLICATION_MANIFEST_PATH, PLATFORM_INSTALLATION_ID, and PLATFORM_ARTIFACT_DIGEST are mandatory",
        );
      }
      const application = JSON.parse(
        readFileSync(deploymentAppManifestPath, "utf8"),
      ) as Parameters<typeof verifyRuntimeDeploymentIdentity>[0]["application"];
      return verifyRuntimeDeploymentIdentity({
        verifierConnectionString: verifierDbUrl,
        runtimeClient: getDbPool(),
        application,
        installationId: deploymentInstallationId as never,
        environment: deploymentEnvironment,
        artifactDigest: deploymentArtifactDigest,
      });
    }
  : undefined;

const rollingUpgradeGuard = new RollingUpgradeCompatibilityGuard({
  workerContractVersion,
  minSupportedJobVersion,
  ...(verifyDeployment ? { verifyDeployment } : {}),
});

const guardedRecoveryFence = {
  async check() {
    const fence = await recoveryFence.check();
    if (!fence.writable) {
      return fence;
    }
    try {
      await rollingUpgradeGuard.assertDeploymentWindowValid();
      return fence;
    } catch (err) {
      return {
        writable: false,
        reason: err instanceof Error ? err.message : "rolling_upgrade_guard_failed",
        checkedAt: Date.now(),
      };
    }
  },
  async assertWritable() {
    await recoveryFence.assertWritable();
    await rollingUpgradeGuard.assertDeploymentWindowValid();
  },
};

appLogger.info("Vibress Worker Initializing...");
const observabilityMonitors = startEventLoopLagMonitor();
const scheduler = new ContentSchedulerWorker(guardedRecoveryFence);
scheduler.start(5000); // 5s sweep interval

const sendScheduler = new NewsletterSendSchedulerWorker(guardedRecoveryFence);
sendScheduler.start(5000); // 5s sweep for due scheduled sends

const outboxDispatcher = outboxBroadcastEnabled
  ? createDefaultOutboxDispatcher({
      recoveryFence: guardedRecoveryFence,
      assertWorkerFence: () => guardedRecoveryFence.assertWritable(),
    })
  : null;
outboxDispatcher?.start(5000);

const platformActionWorker = createPlatformActionWorkerFromEnv({
  pool: getDbPool(),
  recoveryFence: guardedRecoveryFence,
  rollingUpgradeGuard,
});
if (platformActionWorker) {
  appLogger.info("[PlatformActionWorker] Starting platform action worker");
  platformActionWorker.start().catch((err) => {
    appLogger.error("[PlatformActionWorker] Failed to start", {}, err as Error);
  });
} else {
  appLogger.info(
    "[PlatformActionWorker] Disabled (PLATFORM_ACTION_SIGNING_SECRET not configured)",
  );
}
const mediaUploadRecovery = startMediaUploadRecovery(config.system.storageLocalRoot, appLogger);

const emailDeliveryWorker = new EmailDeliveryWorker(guardedRecoveryFence);
emailDeliveryWorker.start().catch((err) => {
  appLogger.error("[EmailWorker] Failed to start", {}, err as Error);
});

const pluginEventWorker = new PluginEventWorker(undefined, guardedRecoveryFence);
pluginEventWorker.start().catch((_error: unknown) => {
  // Operator-approved worker admission is mandatory when configured.
  // Never expose a green readiness endpoint while trusted event delivery
  // is unavailable; secrets or operator filesystem paths are not logged.
  appLogger.error("[PluginEventWorker] Approved release admission failed", {});
  process.exit(1);
});

const webhookDeliveryWorker = new WebhookDeliveryWorker(guardedRecoveryFence);
webhookDeliveryWorker.start().catch((err) => {
  appLogger.error("[WebhookWorker] Failed to start", {}, err as Error);
});

const analyticsWorker = new AnalyticsWorker();
analyticsWorker.start().catch((err) => {
  appLogger.error("[AnalyticsWorker] Failed to start", {}, err as Error);
});

// Raw public-traffic retention (traffic events only; daily aggregates and
// business analytics events are never deleted).
const analyticsRetention = new AnalyticsRetentionSweeper(90);
analyticsRetention.start(24 * 60 * 60 * 1000); // daily sweep

const searchIndexerWorker = new SearchIndexerWorker(
  new WorkerSearchContentSource(),
);
searchIndexerWorker.start().catch((err) => {
  appLogger.error("[SearchIndexer] Failed to start", {}, err as Error);
});

const port = config.ports.workerHealth;

const server = http.createServer((req, res) => {
  if (req.url === "/health/live") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
  } else if (req.url === "/health/ready") {
    (async () => {
      let dbStatus = "ok";
      try {
        await getDbPool().query("SELECT 1");
      } catch {
        dbStatus = "error";
      }

      const redisStatus = connection.status === "ready" ? "ok" : "not_ready";
      const pluginsStatus = pluginEventWorker.isReady() ? "ok" : "not_ready";
      const emailStatus = emailDeliveryWorker.isReady() ? "ok" : "not_ready";
      const webhookStatus = webhookDeliveryWorker.isReady() ? "ok" : "not_ready";
      const analyticsStatus = analyticsWorker.isReady() ? "ok" : "not_ready";
      const searchStatus = searchIndexerWorker.isReady() ? "ok" : "not_ready";
      const platformActionsStatus = platformActionWorker
        ? platformActionWorker.isReady()
          ? "ok"
          : "not_ready"
        : "disabled";
      const fence = await recoveryFence.check();
      const recoveryFenceStatus = fence.writable ? "active" : fence.reason;
      let rollingUpgradeStatus = "ok";
      try {
        await rollingUpgradeGuard.assertDeploymentWindowValid();
      } catch {
        rollingUpgradeStatus = "failed";
      }
      const isReady =
        dbStatus === "ok" &&
        redisStatus === "ok" &&
        pluginsStatus === "ok" &&
        emailStatus === "ok" &&
        webhookStatus === "ok" &&
        analyticsStatus === "ok" &&
        searchStatus === "ok" &&
        (platformActionWorker === null || platformActionsStatus === "ok") &&
        fence.writable &&
        rollingUpgradeStatus === "ok";

      res.writeHead(isReady ? 200 : 503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: isReady ? "ok" : "not_ready",
          checks: {
            redis: redisStatus,
            database: dbStatus,
            pluginEvents: pluginsStatus,
            email: emailStatus,
            webhook: webhookStatus,
            analytics: analyticsStatus,
            search: searchStatus,
            platformActions: platformActionsStatus,
            recoveryFence: recoveryFenceStatus,
            rollingUpgrade: rollingUpgradeStatus,
          },
        }),
      );
    })().catch(() => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "not_ready" }));
    });
  } else if (req.url === "/metrics" && config.observability.metricsEnabled) {
    res.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    });
    res.end(exportMetricsText());
  } else {
    res.writeHead(404);
    res.end();
  }
});

server.listen(port, () => {
  appLogger.info(`Worker health server listening on port ${port}`);
});

const shutdown = async (signal: string) => {
  appLogger.info(`Worker received ${signal}. Shutting down gracefully...`);
  try {
    observabilityMonitors.stop();
    await scheduler.stop();
    await sendScheduler.stop();
    await outboxDispatcher?.stop();
    await platformActionWorker?.stop();
    await analyticsRetention.stop();
    await mediaUploadRecovery.stop();
    await emailDeliveryWorker.stop();
    await webhookDeliveryWorker.stop();
    await pluginEventWorker.stop();
    await analyticsWorker.stop();
    await searchIndexerWorker.stop();
    await closeDefaultOutboxRelayQueue();
    await closeEmailQueue();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) return reject(err);
        resolve();
      });
    });
    await closeRedisClient();
    await closeDbPool();
    const { tracingHandle } = await import("./tracing-init");
    await tracingHandle.stop();
    appLogger.info("Worker closed remaining connections.");
    process.exit(0);
  } catch (err) {
    appLogger.error("Error during worker shutdown", {}, err as Error);
    process.exit(1);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
