import { check, foreignKey, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { platformInstallations, platformTenants } from "./platform-kernel";

export const platformPrincipalOidcIdentities = pgTable("platform_principal_oidc_identities", {
  id: uuid("id").defaultRandom().primaryKey(),
  issuer: text("issuer").notNull(),
  subject: text("subject").notNull(),
  principalId: text("principal_id").notNull(),
  authorizationReference: text("authorization_reference").notNull(),
  linkedByLogin: text("linked_by_login").notNull(),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
  revokedByLogin: text("revoked_by_login"),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, table => ({
  liveIdentity: uniqueIndex("platform_principal_oidc_identity_active_idx").on(table.issuer, table.subject)
    .where(sql`${table.revokedAt} IS NULL`),
  principalIdx: index("platform_principal_oidc_identity_principal_idx").on(table.principalId),
  principalCheck: check("platform_principal_oidc_identity_principal_check", sql`${table.principalId} ~ '^[a-z][a-z0-9_-]{1,62}$' AND ${table.principalId} <> 'pub_default'`),
  revokedPairCheck: check("platform_principal_oidc_identity_revoked_pair_check", sql`(${table.revokedAt} IS NULL AND ${table.revokedByLogin} IS NULL) OR (${table.revokedAt} IS NOT NULL AND ${table.revokedByLogin} IS NOT NULL)`),
}));

export const platformInstallationTenantBindings = pgTable("platform_installation_tenant_bindings", {
  id: uuid("id").defaultRandom().primaryKey(),
  installationId: text("installation_id").notNull(),
  applicationId: text("application_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  authorizationReference: text("authorization_reference").notNull(),
  linkedByLogin: text("linked_by_login").notNull(),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
  revokedByLogin: text("revoked_by_login"),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, table => ({
  activeBinding: uniqueIndex("platform_installation_tenant_binding_active_idx").on(table.installationId, table.applicationId, table.tenantId)
    .where(sql`${table.revokedAt} IS NULL`),
  tenantIdx: index("platform_installation_tenant_binding_tenant_idx").on(table.applicationId, table.tenantId),
  installForeignKey: foreignKey({
    name: "platform_installation_tenant_binding_install_fk",
    columns: [table.installationId, table.applicationId],
    foreignColumns: [platformInstallations.id, platformInstallations.applicationId],
  }).onDelete("restrict"),
  tenantForeignKey: foreignKey({
    name: "platform_installation_tenant_binding_tenant_fk",
    columns: [table.tenantId, table.applicationId],
    foreignColumns: [platformTenants.id, platformTenants.applicationId],
  }).onDelete("restrict"),
  referenceCheck: check("platform_installation_tenant_binding_reference_check", sql`length(btrim(${table.authorizationReference})) BETWEEN 1 AND 256`),
  revokedPairCheck: check("platform_installation_tenant_binding_revoked_pair_check", sql`(${table.revokedAt} IS NULL AND ${table.revokedByLogin} IS NULL) OR (${table.revokedAt} IS NOT NULL AND ${table.revokedByLogin} IS NOT NULL)`),
}));

export const platformInstallationTenantBindingAudit = pgTable("platform_installation_tenant_binding_audit", {
  bindingId: uuid("binding_id").notNull(),
  event: text("event").notNull(),
  installationId: text("installation_id").notNull(),
  applicationId: text("application_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  actorLogin: text("actor_login").notNull(),
  authorizationReference: text("authorization_reference").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
}, table => ({
  primary: primaryKey({ columns: [table.bindingId, table.event] }),
  eventCheck: check("platform_installation_tenant_binding_audit_event_check", sql`${table.event} IN ('BOUND','REVOKED')`),
}));

export const platformPrincipalOidcIdentityAudit = pgTable("platform_principal_oidc_identity_audit", {
  identityId: uuid("identity_id").notNull(),
  event: text("event").notNull(),
  issuer: text("issuer").notNull(),
  subject: text("subject").notNull(),
  principalId: text("principal_id").notNull(),
  actorLogin: text("actor_login").notNull(),
  authorizationReference: text("authorization_reference").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
}, table => ({
  primary: primaryKey({ columns: [table.identityId, table.event] }),
  eventCheck: check("platform_principal_oidc_identity_audit_event_check", sql`${table.event} IN ('LINKED','REVOKED')`),
}));
