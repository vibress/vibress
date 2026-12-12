import {
  getDb,
  plugins,
  PluginRow,
  pluginSettings,
  PluginSettingRow,
  pluginPublicationStates,
  pluginPublicationSettings,
  pluginSchemaMigrations,
  pluginStorageModels,
  pluginPhysicalModels,
  pluginMemberRecords,
  pluginUpgradePlans,
  pluginUnifiedModuleInstallations,
  pluginUnifiedModuleReleaseState,
  auditEvents,
} from "@vibress/database";
import { eq, and, inArray, sql } from "drizzle-orm";
import crypto from "node:crypto";
import {
  PluginRepository,
  PluginSettingRepository,
  Plugin,
  PluginSetting,
  RegisterPluginData,
  PluginStatus,
  PluginPublicationStateRepository,
  PluginPublicationSettingRepository,
  type PluginSettingAuditContext,
} from "../domain/plugin";

export class DrizzlePluginRepository implements PluginRepository {
  constructor(private readonly db: () => ReturnType<typeof getDb> = getDb) {}

  async create(data: RegisterPluginData, audit?: PluginSettingAuditContext): Promise<Plugin> {
    const db = this.db();
    const now = new Date();
    const [row] = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(plugins)
      .values({
        id: data.id || crypto.randomUUID(),
        manifestId: data.manifestId,
        name: data.name,
        version: data.version,
        vibressApiVersion: data.vibressApiVersion,
        description: data.description || null,
        entrypoint: data.entrypoint,
        capabilities: data.capabilities,
        hooks: data.hooks || [],
        settingsSchema: data.settingsSchema || {},
        status: "registered",
        createdAt: now,
        updatedAt: now,
      })
      .returning();
      if (!created) throw new Error("Failed to insert plugin");
      if (audit) await tx.insert(auditEvents).values({
        id: crypto.randomUUID(), publicationId: null,
        actorUserId: audit.actorUserId, requestId: audit.requestId,
        action: "plugin.registered", targetType: "plugin", targetId: created.id,
      });
      return [created];
    });
    if (!row) throw new Error("Failed to insert plugin");
    return this.mapToDomain(row);
  }

  async findById(id: string): Promise<Plugin | null> {
    const db = this.db();
    const rows = await db
      .select()
      .from(plugins)
      .where(eq(plugins.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return this.mapToDomain(row);
  }

  async findByManifestId(manifestId: string): Promise<Plugin | null> {
    const db = this.db();
    const rows = await db
      .select()
      .from(plugins)
      .where(eq(plugins.manifestId, manifestId))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return this.mapToDomain(row);
  }

  async updateStatus(
    id: string, status: PluginStatus, _error?: string,
    audit?: PluginSettingAuditContext,
  ): Promise<Plugin> {
    const row = await this.db().transaction(async (tx) => {
      const [updated] = await tx.update(plugins)
        .set({ status, updatedAt: new Date() })
        .where(eq(plugins.id, id)).returning();
      if (!updated) throw new Error(`Plugin not found: ${id}`);
      if (audit && (status === "active" || status === "inactive")) {
        await tx.insert(auditEvents).values({
          id: crypto.randomUUID(), publicationId: null,
          actorUserId: audit.actorUserId, requestId: audit.requestId,
          action: status === "active" ? "plugin.activated" : "plugin.deactivated",
          targetType: "plugin", targetId: updated.id,
        });
      }
      return updated;
    });
    return this.mapToDomain(row);
  }

  async tryTransitionStatus(
    id: string,
    expected: readonly PluginStatus[],
    status: PluginStatus,
  ): Promise<Plugin | null> {
    if (expected.length === 0) return null;
    const [row] = await this.db().update(plugins)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(plugins.id, id), inArray(plugins.status, [...expected])))
      .returning();
    return row ? this.mapToDomain(row) : null;
  }

  async updateMetadata(
    id: string,
    data: Partial<RegisterPluginData>,
    audit?: PluginSettingAuditContext,
  ): Promise<Plugin> {
    const db = this.db();
    const payload: Record<string, unknown> = { updatedAt: new Date() };
    if (data.name !== undefined) payload.name = data.name;
    if (data.version !== undefined) payload.version = data.version;
    if (data.vibressApiVersion !== undefined)
      payload.vibressApiVersion = data.vibressApiVersion;
    if (data.description !== undefined) payload.description = data.description;
    if (data.entrypoint !== undefined) payload.entrypoint = data.entrypoint;
    if (data.capabilities !== undefined)
      payload.capabilities = data.capabilities;
    if (data.hooks !== undefined) payload.hooks = data.hooks;
    if (data.settingsSchema !== undefined)
      payload.settingsSchema = data.settingsSchema;
    const [row] = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(plugins)
      .set(payload)
      .where(eq(plugins.id, id))
      .returning();
      if (!updated) throw new Error(`Plugin not found: ${id}`);
      if (audit) await tx.insert(auditEvents).values({
        id: crypto.randomUUID(), publicationId: null,
        actorUserId: audit.actorUserId, requestId: audit.requestId,
        action: "plugin.updated", targetType: "plugin", targetId: updated.id,
      });
      return [updated];
    });
    if (!row) throw new Error(`Plugin not found: ${id}`);
    return this.mapToDomain(row);
  }

  async tryUpdateMetadataIfInactive(
    id: string,
    data: Partial<RegisterPluginData>,
    expected: Pick<Plugin, "version" | "updatedAt">,
    audit?: PluginSettingAuditContext,
  ): Promise<Plugin | null> {
    // Force a monotonic optimistic-lock value even for two writes in the same
    // JS millisecond. The prior row timestamp must also match in the UPDATE.
    const nextUpdate = new Date(Math.max(Date.now(), expected.updatedAt.getTime() + 1));
    const payload: Record<string, unknown> = { updatedAt: nextUpdate };
    if (data.name !== undefined) payload.name = data.name;
    if (data.version !== undefined) payload.version = data.version;
    if (data.vibressApiVersion !== undefined) payload.vibressApiVersion = data.vibressApiVersion;
    if (data.description !== undefined) payload.description = data.description;
    if (data.entrypoint !== undefined) payload.entrypoint = data.entrypoint;
    if (data.capabilities !== undefined) payload.capabilities = data.capabilities;
    if (data.hooks !== undefined) payload.hooks = data.hooks;
    if (data.settingsSchema !== undefined) payload.settingsSchema = data.settingsSchema;
    const row = await this.db().transaction(async (tx) => {
      const [updated] = await tx.update(plugins)
        .set(payload)
        .where(and(eq(plugins.id, id),
          eq(plugins.version, expected.version),
          // Preserve the existing optimistic guard for persisted timestamps.
          sql`date_trunc('milliseconds', ${plugins.updatedAt}) = ${expected.updatedAt}::timestamptz`,
          inArray(plugins.status, ["registered", "inactive", "error"])))
        .returning();
      if (updated && audit) await tx.insert(auditEvents).values({
        id: crypto.randomUUID(), publicationId: null,
        actorUserId: audit.actorUserId, requestId: audit.requestId,
        action: "plugin.updated", targetType: "plugin", targetId: updated.id,
      });
      return updated;
    });
    return row ? this.mapToDomain(row) : null;
  }

  async list(): Promise<Plugin[]> {
    const db = this.db();
    const rows = await db.select().from(plugins).orderBy(plugins.createdAt);
    return rows.map((r) => this.mapToDomain(r));
  }

  async hasAppliedMigrations(id: string): Promise<boolean> {
    const rows = await this.db()
      .select({ pluginId: pluginSchemaMigrations.pluginId })
      .from(pluginSchemaMigrations)
      .where(eq(pluginSchemaMigrations.pluginId, id))
      .limit(1);
    return rows.length > 0;
  }

  async delete(id: string): Promise<void> {
    const db = this.db();
    await db.delete(plugins).where(eq(plugins.id, id));
  }

  async hasUnifiedInstallation(id: string): Promise<boolean> {
    const db = this.db();
    const rows = await db
      .select({ pluginId: pluginUnifiedModuleInstallations.pluginId })
      .from(pluginUnifiedModuleInstallations)
      .where(eq(pluginUnifiedModuleInstallations.pluginId, id))
      .limit(1);
    return rows.length > 0;
  }

  async retireUnifiedInstallation(id: string, actorId: string | null): Promise<void> {
    const db = this.db();
    await db.transaction(async (tx) => {
      await tx
        .update(pluginUnifiedModuleInstallations)
        .set({
          state: "revoked",
        })
        .where(
          and(
            eq(pluginUnifiedModuleInstallations.pluginId, id),
            eq(pluginUnifiedModuleInstallations.state, "active"),
          ),
        );
      await tx
        .update(pluginUnifiedModuleReleaseState)
        .set({
          approvalRevision: sql`${pluginUnifiedModuleReleaseState.approvalRevision} + 1`,
          state: "revoked",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(pluginUnifiedModuleReleaseState.pluginId, id),
            eq(pluginUnifiedModuleReleaseState.state, "approved"),
          ),
        );
      await tx
        .update(plugins)
        .set({ status: "deactivated", updatedAt: new Date() })
        .where(eq(plugins.id, id));
    });
  }

  async purgePluginData(id: string, audit: PluginSettingAuditContext): Promise<void> {
    const db = this.db();
    await db.transaction(async (tx) => {
      await tx.delete(pluginPublicationSettings).where(eq(pluginPublicationSettings.pluginId, id));
      await tx.delete(pluginPublicationStates).where(eq(pluginPublicationStates.pluginId, id));
      await tx.delete(pluginMemberRecords).where(eq(pluginMemberRecords.pluginId, id));
      await tx.delete(pluginPhysicalModels).where(eq(pluginPhysicalModels.pluginId, id));
      await tx.delete(pluginStorageModels).where(eq(pluginStorageModels.pluginId, id));
      await tx.delete(pluginSchemaMigrations).where(eq(pluginSchemaMigrations.pluginId, id));
      await tx.delete(pluginUpgradePlans).where(eq(pluginUpgradePlans.pluginId, id));
      await tx.delete(pluginSettings).where(eq(pluginSettings.pluginId, id));
      await tx.delete(plugins).where(eq(plugins.id, id));
      await tx.insert(auditEvents).values({
        id: crypto.randomUUID(),
        publicationId: null,
        actorUserId: audit.actorUserId,
        requestId: audit.requestId,
        action: "plugin.data_purged",
        targetType: "plugin",
        targetId: id,
      });
    });
  }

  private mapToDomain(row: PluginRow): Plugin {
    return {
      id: row.id,
      manifestId: row.manifestId,
      name: row.name,
      version: row.version,
      vibressApiVersion: row.vibressApiVersion,
      description: row.description || null,
      entrypoint: row.entrypoint,
      capabilities: row.capabilities as string[],
      hooks: row.hooks as string[],
      settingsSchema: row.settingsSchema as Record<string, unknown>,
      status: row.status as PluginStatus,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

export class DrizzlePluginSettingRepository implements PluginSettingRepository {
  async set(
    pluginId: string,
    key: string,
    value: string | null,
    encryptedValue: string | null,
    isSecret: boolean,
  ): Promise<void> {
    const db = getDb();
    const existing = await db
      .select()
      .from(pluginSettings)
      .where(
        and(eq(pluginSettings.pluginId, pluginId), eq(pluginSettings.key, key)),
      )
      .limit(1);

    if (existing[0]) {
      await db
        .update(pluginSettings)
        .set({ value, encryptedValue, isSecret, updatedAt: new Date() })
        .where(eq(pluginSettings.id, existing[0].id));
    } else {
      await db.insert(pluginSettings).values({
        id: crypto.randomUUID(),
        pluginId,
        key,
        value,
        encryptedValue,
        isSecret,
        updatedAt: new Date(),
        createdAt: new Date(),
      });
    }
  }

  async listForPlugin(pluginId: string): Promise<PluginSetting[]> {
    const db = getDb();
    const rows = await db
      .select()
      .from(pluginSettings)
      .where(eq(pluginSettings.pluginId, pluginId));
    return rows.map((r) => this.mapToDomain(r));
  }

  async getSecret(pluginId: string, key: string): Promise<string | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(pluginSettings)
      .where(
        and(eq(pluginSettings.pluginId, pluginId), eq(pluginSettings.key, key)),
      )
      .limit(1);
    const row = rows[0];
    if (!row || !row.encryptedValue) return null;
    return row.encryptedValue;
  }

  private mapToDomain(row: PluginSettingRow): PluginSetting {
    return {
      id: row.id,
      pluginId: row.pluginId,
      key: row.key,
      value: row.value,
      encryptedValue: row.encryptedValue,
      isSecret: row.isSecret,
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
    };
  }
}

/** No legacy backfill: an absent row is disabled in this publication. */
export class DrizzlePluginPublicationStateRepository implements PluginPublicationStateRepository {
  async hasAnyState(pluginId: string): Promise<boolean> {
    const rows = await getDb().select({ publicationId: pluginPublicationStates.publicationId })
      .from(pluginPublicationStates)
      .where(eq(pluginPublicationStates.pluginId, pluginId))
      .limit(1);
    return rows.length > 0;
  }

  async isEnabled(pluginId: string, publicationId: string): Promise<boolean> {
    const rows = await getDb().select({ enabled: pluginPublicationStates.enabled })
      .from(pluginPublicationStates)
      .where(and(
        eq(pluginPublicationStates.pluginId, pluginId),
        eq(pluginPublicationStates.publicationId, publicationId),
      ))
      .limit(1);
    return rows[0]?.enabled === true;
  }

  async setEnabled(
    pluginId: string, publicationId: string, enabled: boolean,
    audit?: PluginSettingAuditContext,
  ): Promise<void> {
    await getDb().transaction(async (tx) => {
      const updated = await tx.insert(pluginPublicationStates)
        .values({ pluginId, publicationId, enabled })
        .onConflictDoUpdate({
          target: [pluginPublicationStates.pluginId, pluginPublicationStates.publicationId],
          set: { enabled, updatedAt: new Date() },
          setWhere: sql`${pluginPublicationStates.enabled} IS DISTINCT FROM ${enabled}`,
        }).returning({ pluginId: pluginPublicationStates.pluginId });
      // An idempotent repeat has no state change and must not fabricate an
      // audit transition. First explicit false set is still a real decision.
      if (audit && updated.length === 1) {
        await tx.insert(auditEvents).values({
          id: crypto.randomUUID(), publicationId,
          actorUserId: audit.actorUserId, requestId: audit.requestId,
          action: enabled ? "plugin.publication_enabled" : "plugin.publication_disabled",
          targetType: "plugin", targetId: pluginId,
        });
      }
    });
  }
}

export class DrizzlePluginPublicationSettingRepository
  implements PluginPublicationSettingRepository {
  async setMany(
    pluginId: string,
    publicationId: string,
    entries: ReadonlyArray<{
      key: string;
      value: string | null;
      encryptedValue: string | null;
      isSecret: boolean;
    }>,
    audit?: PluginSettingAuditContext,
  ): Promise<void> {
    await getDb().transaction(async (tx) => {
      for (const { key, value, encryptedValue, isSecret } of entries) {
        await tx.insert(pluginPublicationSettings)
          .values({
            id: crypto.randomUUID(),
            pluginId,
            publicationId,
            key,
            value,
            encryptedValue,
            isSecret,
          })
          .onConflictDoUpdate({
            target: [
              pluginPublicationSettings.pluginId,
              pluginPublicationSettings.publicationId,
              pluginPublicationSettings.key,
            ],
            set: { value, encryptedValue, isSecret, updatedAt: new Date() },
          });
      }
      if (audit) {
        // Audit and ciphertext writes commit atomically. No plaintext,
        // ciphertext or secret key names enter the audit metadata.
        await tx.insert(auditEvents).values({
          id: crypto.randomUUID(),
          publicationId,
          actorUserId: audit.actorUserId,
          requestId: audit.requestId,
          action: "plugin.publication_settings_updated",
          targetType: "plugin",
          targetId: pluginId,
          metadata: {
            updatedSettingCount: entries.length,
            replacedSecretCount: entries.filter((entry) => entry.isSecret).length,
          },
        });
      }
    });
  }

  async listForPlugin(pluginId: string, publicationId: string): Promise<PluginSetting[]> {
    const rows = await getDb().select().from(pluginPublicationSettings)
      .where(and(
        eq(pluginPublicationSettings.pluginId, pluginId),
        eq(pluginPublicationSettings.publicationId, publicationId),
      ));
    return rows.map((row) => ({
      id: row.id,
      pluginId: row.pluginId,
      key: row.key,
      value: row.value,
      encryptedValue: row.encryptedValue,
      isSecret: row.isSecret,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  async deleteSecret(
    pluginId: string, publicationId: string, key: string,
    audit: PluginSettingAuditContext,
  ): Promise<boolean> {
    return getDb().transaction(async (tx) => {
      // The composite ownership predicate applies to every destructive write.
      const deleted = await tx.delete(pluginPublicationSettings).where(and(
        eq(pluginPublicationSettings.pluginId, pluginId),
        eq(pluginPublicationSettings.publicationId, publicationId),
        eq(pluginPublicationSettings.key, key),
        eq(pluginPublicationSettings.isSecret, true),
      )).returning({ id: pluginPublicationSettings.id });
      if (deleted.length) {
        await tx.insert(auditEvents).values({
          id: crypto.randomUUID(),
          publicationId,
          actorUserId: audit.actorUserId,
          requestId: audit.requestId,
          action: "plugin.publication_secret_revoked",
          targetType: "plugin",
          targetId: pluginId,
          metadata: { revokedSecretCount: deleted.length },
        });
      }
      return deleted.length > 0;
    });
  }

  async getSecret(pluginId: string, publicationId: string, key: string): Promise<string | null> {
    const rows = await getDb().select({
      encryptedValue: pluginPublicationSettings.encryptedValue,
    }).from(pluginPublicationSettings)
      .where(and(
        eq(pluginPublicationSettings.pluginId, pluginId),
        eq(pluginPublicationSettings.publicationId, publicationId),
        eq(pluginPublicationSettings.key, key),
        eq(pluginPublicationSettings.isSecret, true),
      )).limit(1);
    return rows[0]?.encryptedValue ?? null;
  }
}
