import { getDbPool } from "@vibress/database";
import { asInstallationId } from "@vibress/platform-kernel";
import {
  UnifiedModuleReleaseRepository,
  VIBRESS_CORE_APPLICATION,
} from "@vibress/plugins";

/**
 * Operator-only reconciliation and rollout CLI (uses owner DATABASE_URL).
 * Subcommands:
 *   enroll <pluginId> <authorizationReference>
 *   reconcile <pluginId>
 *   rollout-start <windowId> <fromArtifact> <toArtifact> <fromLockfile> <toLockfile> [ttlSeconds]
 *   rollout-complete <windowId>
 *   rollout-abort <windowId>
 *   retire <pluginId>
 */
function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`MISSING_ENV_${name}`);
  return value;
}

function deploymentConfig() {
  return {
    application: VIBRESS_CORE_APPLICATION,
    installationId: asInstallationId(requireEnv("VIBRESS_INSTALLATION_ID")),
    environment: requireEnv("PLATFORM_ENVIRONMENT"),
    artifactDigest: requireEnv("PLATFORM_ARTIFACT_DIGEST"),
  };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const pool = getDbPool();
  const repo = new UnifiedModuleReleaseRepository(pool);
  try {
    if (command === "enroll") {
      const [pluginId, authRef] = args;
      if (!pluginId || !authRef) throw new Error("USAGE_ENROLL");
      await repo.enroll(pluginId, deploymentConfig(), authRef);
      process.stdout.write(JSON.stringify({ ok: true, command, pluginId }) + "\n");
      return;
    }
    if (command === "reconcile") {
      const [pluginId] = args;
      if (!pluginId) throw new Error("USAGE_RECONCILE");
      const release = await repo.persistReconciliation(pluginId, deploymentConfig());
      process.stdout.write(
        JSON.stringify({
          ok: true,
          command,
          pluginId,
          releaseId: release.releaseId,
          approvalRevision: release.approvalRevision,
          reconciliationSha256: release.reconciliationSha256,
        }) + "\n",
      );
      return;
    }
    if (command === "rollout-start") {
      const [id, fromArtifactDigest, toArtifactDigest, fromLockfileSha256, toLockfileSha256, ttlRaw] = args;
      if (!id || !fromArtifactDigest || !toArtifactDigest || !fromLockfileSha256 || !toLockfileSha256) {
        throw new Error("USAGE_ROLLOUT_START");
      }
      await repo.startRolloutWindow({
        id,
        deployment: deploymentConfig(),
        fromArtifactDigest,
        toArtifactDigest,
        fromLockfileSha256,
        toLockfileSha256,
        ttlSeconds: ttlRaw ? Number(ttlRaw) : undefined,
        startedBy: process.env.USER ?? "operator",
      });
      process.stdout.write(JSON.stringify({ ok: true, command, id }) + "\n");
      return;
    }
    if (command === "rollout-complete" || command === "rollout-abort") {
      const [id] = args;
      if (!id) throw new Error("USAGE_ROLLOUT_CLOSE");
      await repo.closeRolloutWindow(
        id,
        command === "rollout-complete" ? "completed" : "aborted",
        process.env.USER ?? "operator",
      );
      process.stdout.write(JSON.stringify({ ok: true, command, id }) + "\n");
      return;
    }
    if (command === "retire") {
      const [pluginId] = args;
      if (!pluginId) throw new Error("USAGE_RETIRE");
      await repo.retireInstallationBinding(pluginId, deploymentConfig(), process.env.USER ?? "operator");
      process.stdout.write(JSON.stringify({ ok: true, command, pluginId }) + "\n");
      return;
    }
    throw new Error("UNKNOWN_RECONCILE_COMMAND");
  } finally {
    await pool.end();
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Unified module reconciliation failed");
  process.exitCode = 1;
});
