import {
  bigint,
  foreignKey,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { plugins } from "./platform";
import { platformInstallations } from "./platform-kernel";

export const pluginUnifiedModuleInstallations = pgTable(
  "plugin_unified_module_installations",
  {
    pluginId: text("plugin_id")
      .primaryKey()
      .references(() => plugins.id, { onDelete: "restrict" }),
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    state: text("state").notNull().default("active"),
    authorizationReference: text("authorization_reference").notNull(),
    enrolledBy: text("enrolled_by").notNull(),
    enrolledAt: timestamp("enrolled_at", { withTimezone: true }).notNull(),
    revokedBy: text("revoked_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => ({
    ownerUnique: uniqueIndex("plugin_unified_module_installation_owner_uq").on(
      table.pluginId,
      table.installationId,
      table.applicationId,
    ),
    installationScope: foreignKey({
      name: "plugin_unified_module_installation_scope_fk",
      columns: [table.installationId, table.applicationId],
      foreignColumns: [
        platformInstallations.id,
        platformInstallations.applicationId,
      ],
    }).onDelete("restrict"),
  }),
);

export const pluginUnifiedModuleReleaseState = pgTable(
  "plugin_unified_module_release_state",
  {
    pluginId: text("plugin_id").primaryKey(),
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    approvalRevision: bigint("approval_revision", { mode: "number" }).notNull(),
    state: text("state").notNull(),
    releaseId: text("release_id").notNull(),
    moduleId: text("module_id").notNull(),
    moduleVersion: text("module_version").notNull(),
    canonicalManifest: text("canonical_manifest").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    artifactSha256: text("artifact_sha256").notNull(),
    signedLockfileSha256: text("signed_lockfile_sha256").notNull(),
    signerSha256: text("signer_sha256").notNull(),
    approvalId: text("approval_id").notNull(),
    compatibilityEvidence: jsonb("compatibility_evidence").notNull(),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }).notNull(),
    reconciliationSha256: text("reconciliation_sha256").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    ownerBinding: foreignKey({
      name: "plugin_unified_module_release_owner_fk",
      columns: [table.pluginId, table.installationId, table.applicationId],
      foreignColumns: [
        pluginUnifiedModuleInstallations.pluginId,
        pluginUnifiedModuleInstallations.installationId,
        pluginUnifiedModuleInstallations.applicationId,
      ],
    }).onDelete("restrict"),
  }),
);

export const pluginUnifiedModuleReleaseAudit = pgTable(
  "plugin_unified_module_release_audit",
  {
    pluginId: text("plugin_id").notNull(),
    approvalRevision: bigint("approval_revision", { mode: "number" }).notNull(),
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    state: text("state").notNull(),
    releaseId: text("release_id").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    artifactSha256: text("artifact_sha256").notNull(),
    signedLockfileSha256: text("signed_lockfile_sha256").notNull(),
    signerSha256: text("signer_sha256").notNull(),
    approvalId: text("approval_id").notNull(),
    reconciliationSha256: text("reconciliation_sha256").notNull(),
    actor: text("actor").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    identity: primaryKey({ columns: [table.pluginId, table.approvalRevision] }),
    ownerBinding: foreignKey({
      name: "plugin_unified_module_release_audit_owner_fk",
      columns: [table.pluginId, table.installationId, table.applicationId],
      foreignColumns: [
        pluginUnifiedModuleInstallations.pluginId,
        pluginUnifiedModuleInstallations.installationId,
        pluginUnifiedModuleInstallations.applicationId,
      ],
    }).onDelete("restrict"),
  }),
);

export const platformDeploymentRolloutWindows = pgTable(
  "platform_deployment_rollout_windows",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id").notNull(),
    installationId: text("installation_id").notNull(),
    environment: text("environment").notNull(),
    fromArtifactDigest: text("from_artifact_digest").notNull(),
    toArtifactDigest: text("to_artifact_digest").notNull(),
    fromLockfileSha256: text("from_lockfile_sha256").notNull(),
    toLockfileSha256: text("to_lockfile_sha256").notNull(),
    state: text("state").notNull().default("rolling"),
    startedBy: text("started_by").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    closedBy: text("closed_by"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => ({
    installationScope: foreignKey({
      name: "platform_deployment_rollout_window_scope_fk",
      columns: [table.installationId, table.applicationId],
      foreignColumns: [
        platformInstallations.id,
        platformInstallations.applicationId,
      ],
    }).onDelete("restrict"),
  }),
);
