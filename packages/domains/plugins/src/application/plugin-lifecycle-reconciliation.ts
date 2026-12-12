import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  auditEvents,
  getDb,
  plugins,
  pluginUnifiedModuleInstallations,
  pluginUnifiedModuleReleaseState,
  pluginUpgradePlans,
} from "@vibress/database";

export type InterruptedLifecyclePhase =
  | "installation"
  | "activation"
  | "upgrade"
  | "rollback"
  | "retirement";

export interface PluginLifecycleReconciliationInput {
  readonly pluginId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly requestId?: string;
  readonly db?: () => ReturnType<typeof getDb>;
}

export interface PluginLifecycleReconciliationAction {
  readonly phase: InterruptedLifecyclePhase;
  readonly targetId: string;
  readonly action: "reconciled" | "already_consistent" | "requires_operator_rollback";
  readonly detail: string;
}

export interface PluginLifecycleReconciliationReport {
  readonly pluginId: string;
  readonly reconciledAt: string;
  readonly actions: readonly PluginLifecycleReconciliationAction[];
}

const INTERRUPTED_UPGRADE_STATUSES = [
  "quiesced",
  "migrated",
  "activated",
  "observed",
] as const;

/**
 * Crash-safe reconciliation for interrupted plugin installation, activation,
 * upgrade, rollback, and retirement transitions using the durable plugin and
 * unified-module registry tables.
 */
export async function reconcileInterruptedPluginLifecycle(
  input: PluginLifecycleReconciliationInput,
): Promise<PluginLifecycleReconciliationReport> {
  const actorId = input.actorId.trim();
  const reason = input.reason.trim();
  if (!input.pluginId.trim() || !actorId || reason.length < 3) {
    throw new Error("PLUGIN_LIFECYCLE_RECONCILE_INVALID_INPUT");
  }

  const db = (input.db ?? getDb)();
  const now = new Date();
  const actions: PluginLifecycleReconciliationAction[] = [];

  await db.transaction(async (tx) => {
    const [pluginRow] = await tx
      .select({
        id: plugins.id,
        version: plugins.version,
        status: plugins.status,
      })
      .from(plugins)
      .where(eq(plugins.id, input.pluginId))
      .for("update")
      .limit(1);

    if (!pluginRow) {
      throw new Error(`PLUGIN_NOT_FOUND:${input.pluginId}`);
    }

    const [installation] = await tx
      .select()
      .from(pluginUnifiedModuleInstallations)
      .where(eq(pluginUnifiedModuleInstallations.pluginId, pluginRow.id))
      .for("update")
      .limit(1);

    const [releaseState] = await tx
      .select()
      .from(pluginUnifiedModuleReleaseState)
      .where(eq(pluginUnifiedModuleReleaseState.pluginId, pluginRow.id))
      .for("update")
      .limit(1);

    // 1. Interrupted installation / retirement reconciliation
    if (installation) {
      if (installation.state === "retired" && pluginRow.status === "active") {
        await tx
          .update(plugins)
          .set({ status: "disabled", updatedAt: now })
          .where(eq(plugins.id, pluginRow.id));
        actions.push({
          phase: "retirement",
          targetId: pluginRow.id,
          action: "reconciled",
          detail: "Disabled plugin row to match retired unified-module installation",
        });
      } else if (installation.state === "active" && !releaseState) {
        actions.push({
          phase: "installation",
          targetId: pluginRow.id,
          action: "requires_operator_rollback",
          detail: "Active installation binding lacks reconciled unified-module release state",
        });
      } else {
        actions.push({
          phase: "installation",
          targetId: pluginRow.id,
          action: "already_consistent",
          detail: `Installation state '${installation.state}' is consistent`,
        });
      }
    }

    // 2. Interrupted upgrade / activation / rollback reconciliation
    const interruptedPlans = await tx
      .select()
      .from(pluginUpgradePlans)
      .where(
        and(
          eq(pluginUpgradePlans.pluginId, pluginRow.id),
          inArray(pluginUpgradePlans.status, [...INTERRUPTED_UPGRADE_STATUSES]),
        ),
      )
      .for("update");

    for (const plan of interruptedPlans) {
      if (plan.status === "activated" || plan.status === "observed") {
        if (pluginRow.version === plan.fromVersion) {
          // Crash occurred after plan marked activated/observed or partial rollback
          await tx
            .update(pluginUpgradePlans)
            .set({ status: "rolled_back", updatedAt: now })
            .where(eq(pluginUpgradePlans.id, plan.id));
          actions.push({
            phase: "rollback",
            targetId: plan.id,
            action: "reconciled",
            detail: `Reconciled interrupted plan ${plan.id} to rolled_back matching plugin version ${pluginRow.version}`,
          });
        } else if (pluginRow.version === plan.toVersion) {
          await tx
            .update(pluginUpgradePlans)
            .set({ status: "completed", updatedAt: now })
            .where(eq(pluginUpgradePlans.id, plan.id));
          actions.push({
            phase: "activation",
            targetId: plan.id,
            action: "reconciled",
            detail: `Completed interrupted activation plan ${plan.id} matching plugin version ${pluginRow.version}`,
          });
        } else {
          actions.push({
            phase: "upgrade",
            targetId: plan.id,
            action: "requires_operator_rollback",
            detail: `Plugin version ${pluginRow.version} diverges from plan ${plan.fromVersion} -> ${plan.toVersion}`,
          });
        }
      } else {
        // quiesced or migrated interrupted before activation: abort safely
        await tx
          .update(pluginUpgradePlans)
          .set({ status: "aborted", updatedAt: now })
          .where(eq(pluginUpgradePlans.id, plan.id));
        actions.push({
          phase: "upgrade",
          targetId: plan.id,
          action: "reconciled",
          detail: `Aborted pre-activation interrupted upgrade plan ${plan.id} (was ${plan.status})`,
        });
      }
    }

    if (actions.some((a) => a.action !== "already_consistent")) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        publicationId: null,
        actorUserId: actorId,
        requestId: input.requestId ?? randomUUID(),
        action: "plugin.lifecycle.reconciled",
        targetType: "plugin",
        targetId: pluginRow.id,
        metadata: {
          reason,
          actions,
        },
      });
    }
  });

  return {
    pluginId: input.pluginId,
    reconciledAt: now.toISOString(),
    actions,
  };
}
