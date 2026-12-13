import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const platformTenantOffboardingJobs = pgTable("platform_tenant_offboarding_jobs", {
  id: text("id").primaryKey(),
  installationId: text("installation_id").notNull(),
  applicationId: text("application_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  requestedBy: text("requested_by").notNull(),
  status: text("status").notNull().default("PENDING"),
  legalHold: boolean("legal_hold").notNull().default(false),
  exportManifestDigest: text("export_manifest_digest"),
  surfacesJson: jsonb("surfaces_json").notNull().default([]),
  journalEntriesJson: jsonb("journal_entries_json").notNull().default([]),
  legalHoldReleaseJson: jsonb("legal_hold_release_json"),
  backupErasureClaim: text("backup_erasure_claim").notNull().default("NOT_CLAIMED"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const platformTenantTombstones = pgTable(
  "platform_tenant_tombstones",
  {
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    reason: text("reason").notNull(),
    digest: text("digest").notNull(),
    backupErasureClaim: text("backup_erasure_claim").notNull().default("NOT_CLAIMED"),
    offboardedAt: timestamp("offboarded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.installationId, t.applicationId, t.tenantId] })],
);

export const platformInboxEvents = pgTable(
  "platform_inbox_events",
  {
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    eventId: text("event_id").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    status: text("status").notNull().default("processed"),
    attemptCount: integer("attempt_count").notNull().default(1),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    lastError: text("last_error"),
    envelopeJson: jsonb("envelope_json"),
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true }),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.installationId, t.applicationId, t.tenantId, t.eventId] })],
);

export const platformWorkflowRuns = pgTable("platform_workflow_runs", {
  id: text("id").primaryKey(),
  installationId: text("installation_id").notNull(),
  applicationId: text("application_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  workflowName: text("workflow_name").notNull(),
  status: text("status").notNull(),
  stateJson: jsonb("state_json").notNull().default({}),
  completedSteps: jsonb("completed_steps").notNull().default([]),
  failedStep: text("failed_step"),
  errorMessage: text("error_message"),
  fenceEpoch: integer("fence_epoch").notNull().default(1),
  leaseOwner: text("lease_owner"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  attemptCount: integer("attempt_count").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const platformApiIdempotencyReceipts = pgTable(
  "platform_api_idempotency_receipts",
  {
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    principalId: text("principal_id").notNull(),
    operationId: text("operation_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    httpMethod: text("http_method").notNull(),
    routePath: text("route_path").notNull(),
    requestDigest: text("request_digest").notNull(),
    responseStatus: integer("response_status").notNull(),
    responseBodyJson: jsonb("response_body_json").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      columns: [
        t.installationId,
        t.applicationId,
        t.tenantId,
        t.principalId,
        t.operationId,
        t.idempotencyKey,
      ],
    }),
  ],
);

export const platformEventDeadLetters = pgTable("platform_event_dead_letters", {
  id: text("id").primaryKey(),
  sourceKind: text("source_kind").notNull(),
  installationId: text("installation_id").notNull(),
  applicationId: text("application_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  eventId: text("event_id").notNull(),
  eventType: text("event_type").notNull(),
  schemaVersion: integer("schema_version").notNull(),
  envelopeJson: jsonb("envelope_json").notNull(),
  failureCode: text("failure_code").notNull(),
  errorMessage: text("error_message").notNull(),
  attemptCount: integer("attempt_count").notNull().default(1),
  quarantinedAt: timestamp("quarantined_at", { withTimezone: true }).notNull().defaultNow(),
  replayedAt: timestamp("replayed_at", { withTimezone: true }),
  replayCount: integer("replay_count").notNull().default(0),
  replayedBy: text("replayed_by"),
});

export const platformTenantEntitlements = pgTable(
  "platform_tenant_entitlements",
  {
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    metric: text("metric").notNull(),
    limitValue: integer("limit_value").notNull(),
    usedValue: integer("used_value").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.installationId, t.applicationId, t.tenantId, t.metric] })],
);

export const platformAgentAuditLogs = pgTable("platform_agent_audit_logs", {
  id: text("id").primaryKey(),
  installationId: text("installation_id").notNull(),
  applicationId: text("application_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  principalId: text("principal_id").notNull(),
  toolName: text("tool_name").notNull(),
  approved: boolean("approved").notNull().default(false),
  outcome: text("outcome").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const platformCrmRecords = pgTable(
  "platform_crm_records",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    resourceId: text("resource_id").notNull(),
    version: integer("version").notNull().default(1),
    dataJson: jsonb("data_json").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("platform_crm_records_scope_idx").on(t.applicationId, t.tenantId, t.resourceId)],
);

// Canonical definitions for the tables already created by migration 0065.
export const platformVisualAppIrs = pgTable(
  "platform_visual_app_irs",
  {
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    appId: text("app_id").notNull(),
    epoch: integer("epoch").notNull().default(1),
    irJson: jsonb("ir_json").notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.installationId, t.applicationId, t.tenantId, t.appId] })],
);

export const platformCloudUsageEvents = pgTable(
  "platform_cloud_usage_events",
  {
    installationId: text("installation_id").notNull(),
    applicationId: text("application_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    eventId: text("event_id").notNull(),
    units: integer("units").notNull(),
    providerMode: text("provider_mode").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.installationId, t.applicationId, t.tenantId, t.eventId] }),
    check("platform_cloud_usage_events_units_check", sql`${t.units} > 0`),
  ],
);
