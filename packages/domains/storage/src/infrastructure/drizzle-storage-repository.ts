import {
  getDb,
  mediaAssets,
  mediaUploadIntents,
  storageConfigurations,
  uploadSessions,
} from "@vibress/database";
import { eq, desc, sql } from "drizzle-orm";
import { StorageError } from "@vibress/storage-core";
import {
  StorageConfiguration,
  CreateStorageConfigurationData,
  UpdateStorageConfigurationData,
  UploadSession,
} from "../domain/storage-config";
import crypto from "node:crypto";

export class DrizzleStorageRepository {
  /** Called inside a transaction. The advisory key is scoped to this database. */
  async lockRouting(mode: "shared" | "exclusive"): Promise<void> {
    await getDb().execute(sql`SET LOCAL lock_timeout = '5s'`);
    if (mode === "shared") {
      await getDb().execute(sql`SELECT pg_advisory_xact_lock_shared(1929389, 1)`);
    } else {
      await getDb().execute(sql`SELECT pg_advisory_xact_lock(1929389, 1)`);
    }
  }

  async listConfigurations(): Promise<StorageConfiguration[]> {
    const db = getDb();
    const rows = await db
      .select()
      .from(storageConfigurations)
      .orderBy(desc(storageConfigurations.createdAt));

    return rows.map((r) => this.mapConfigToDomain(r));
  }

  async findConfigurationById(
    id: string,
  ): Promise<StorageConfiguration | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(storageConfigurations)
      .where(eq(storageConfigurations.id, id))
      .limit(1);

    const row = rows[0];
    if (!row) return null;
    return this.mapConfigToDomain(row);
  }

  async findActiveConfiguration(): Promise<StorageConfiguration | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(storageConfigurations)
      .where(eq(storageConfigurations.isActive, true))
      .limit(2);

    if (rows.length > 1) {
      throw new StorageError("Multiple active storage configurations", "STORAGE_CONFIGURATION_INVALID");
    }
    const row = rows[0];
    if (!row) return null;
    return this.mapConfigToDomain(row);
  }

  async createConfiguration(
    data: CreateStorageConfigurationData & {
      encryptedCredentials?: string | null;
    },
  ): Promise<StorageConfiguration> {
    const db = getDb();
    const id = data.id || crypto.randomUUID();
    const now = new Date();

    const insertPayload = {
      id,
      name: data.name,
      providerType: data.providerType,
      endpoint: data.endpoint || null,
      region: data.region || null,
      bucket: data.bucket || null,
      publicBaseUrl: data.publicBaseUrl || null,
      forcePathStyle: data.forcePathStyle ?? false,
      encryptedCredentials: data.encryptedCredentials || null,
      encryptionVersion: 1,
      isActive: false,
      createdBy: data.createdBy || null,
      createdAt: now,
      updatedAt: now,
    };

    const rows = await db
      .insert(storageConfigurations)
      .values(insertPayload)
      .returning();
    const row = rows[0];
    if (!row) throw new Error("Failed to insert storage configuration");
    return this.mapConfigToDomain(row);
  }

  async updateConfiguration(
    id: string,
    data: UpdateStorageConfigurationData & {
      encryptedCredentials?: string | null;
    },
  ): Promise<StorageConfiguration> {
    const db = getDb();
    const now = new Date();

    const updatePayload: Record<string, unknown> = {
      updatedAt: sql`greatest(${now.toISOString()}::timestamptz,
        ${storageConfigurations.updatedAt} + interval '1 millisecond')`,
    };

    if (data.name !== undefined) updatePayload.name = data.name;
    if (data.providerType !== undefined)
      updatePayload.providerType = data.providerType;
    if (data.endpoint !== undefined) updatePayload.endpoint = data.endpoint;
    if (data.region !== undefined) updatePayload.region = data.region;
    if (data.bucket !== undefined) updatePayload.bucket = data.bucket;
    if (data.publicBaseUrl !== undefined)
      updatePayload.publicBaseUrl = data.publicBaseUrl;
    if (data.forcePathStyle !== undefined)
      updatePayload.forcePathStyle = data.forcePathStyle;
    if (data.encryptedCredentials !== undefined)
      updatePayload.encryptedCredentials = data.encryptedCredentials;

    const [row] = await db
      .update(storageConfigurations)
      .set(updatePayload)
      .where(eq(storageConfigurations.id, id))
      .returning();

    if (!row) throw new Error(`Storage configuration not found: ${id}`);
    return this.mapConfigToDomain(row);
  }

  async activateConfiguration(id: string): Promise<StorageConfiguration> {
    const db = getDb();
    const now = new Date();

    await this.deactivateConfigurations();

    // Activate target
    const [row] = await db
      .update(storageConfigurations)
      .set({
        isActive: true,
        updatedAt: sql`greatest(${now.toISOString()}::timestamptz,
          ${storageConfigurations.updatedAt} + interval '1 millisecond')`,
      })
      .where(eq(storageConfigurations.id, id))
      .returning();

    if (!row)
      throw new Error(`Storage configuration not found to activate: ${id}`);
    return this.mapConfigToDomain(row);
  }

  async deactivateConfigurations(): Promise<void> {
    await getDb().update(storageConfigurations)
      .set({ isActive: false })
      .where(eq(storageConfigurations.isActive, true));
  }

  async configurationInUse(id: string): Promise<boolean> {
    const [references] = (await getDb().execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM ${uploadSessions} WHERE ${uploadSessions.storageConfigurationId} = ${id}
      ) OR EXISTS (
        SELECT 1 FROM ${mediaUploadIntents} WHERE ${mediaUploadIntents.storageConfigurationId} = ${id}
      ) OR EXISTS (
        SELECT 1 FROM ${mediaAssets} WHERE ${mediaAssets.storageProvider} = ${id}
      ) AS present
    `)).rows;
    return references?.present === true;
  }

  async deleteConfiguration(id: string): Promise<void> {
    await getDb().delete(storageConfigurations).where(eq(storageConfigurations.id, id));
  }

  // Upload Session methods
  async createUploadSession(data: {
    id?: string;
    actorId: string;
    publicationId?: string | null;
    installationId?: string | null;
    configurationRevision?: Date | null;
    storageConfigurationId?: string | null;
    storageKey: string;
    originalFilename: string;
    declaredMime: string;
    expectedSize: number;
    assetType: "image" | "video" | "audio" | "file";
    expiresAt: Date;
    multipartUploadId?: string | null;
  }): Promise<UploadSession> {
    const db = getDb();
    const id = data.id || crypto.randomUUID();
    const now = new Date();

    const insertPayload = {
      id,
      actorId: data.actorId,
      publicationId: data.publicationId ?? null,
      installationId: data.installationId ?? null,
      configurationRevision: data.configurationRevision ?? null,
      storageConfigurationId: data.storageConfigurationId || null,
      storageKey: data.storageKey,
      originalFilename: data.originalFilename,
      declaredMime: data.declaredMime,
      expectedSize: data.expectedSize,
      assetType: data.assetType,
      state: "pending",
      expiresAt: data.expiresAt,
      multipartUploadId: data.multipartUploadId || null,
      createdAt: now,
      updatedAt: now,
    };

    const rows = await db
      .insert(uploadSessions)
      .values(insertPayload)
      .returning();
    const row = rows[0];
    if (!row) throw new Error("Failed to insert upload session");
    return this.mapSessionToDomain(row);
  }

  async findUploadSessionById(id: string, lock = false): Promise<UploadSession | null> {
    const query = getDb().select().from(uploadSessions).where(eq(uploadSessions.id, id)).limit(1);
    const rows = await (lock ? query.for("update") : query);
    const row = rows[0];
    if (!row) return null;
    return this.mapSessionToDomain(row);
  }

  async reserveMultipartParts(id: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
    await getDb().update(uploadSessions).set({ multipartParts: parts, updatedAt: new Date() })
      .where(eq(uploadSessions.id, id));
  }

  async updateUploadSessionState(
    id: string,
    state: "pending" | "uploaded" | "verified" | "failed",
  ): Promise<UploadSession> {
    const db = getDb();
    const now = new Date();

    const [row] = await db
      .update(uploadSessions)
      .set({ state, updatedAt: now })
      .where(eq(uploadSessions.id, id))
      .returning();

    if (!row) throw new Error(`Upload session not found: ${id}`);
    return this.mapSessionToDomain(row);
  }

  private mapConfigToDomain(
    row: typeof storageConfigurations.$inferSelect,
  ): StorageConfiguration {
    return {
      id: row.id,
      name: row.name,
      providerType: row.providerType,
      endpoint: row.endpoint,
      region: row.region,
      bucket: row.bucket,
      publicBaseUrl: row.publicBaseUrl,
      forcePathStyle: row.forcePathStyle,
      encryptedCredentials: row.encryptedCredentials,
      encryptionVersion: row.encryptionVersion,
      isActive: row.isActive,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapSessionToDomain(
    row: typeof uploadSessions.$inferSelect,
  ): UploadSession {
    return {
      id: row.id,
      actorId: row.actorId,
      publicationId: row.publicationId,
      installationId: row.installationId,
      configurationRevision: row.configurationRevision,
      multipartParts: row.multipartParts,
      storageConfigurationId: row.storageConfigurationId,
      storageKey: row.storageKey,
      originalFilename: row.originalFilename,
      declaredMime: row.declaredMime,
      expectedSize: row.expectedSize,
      assetType: row.assetType as UploadSession["assetType"],
      state: row.state as UploadSession["state"],
      expiresAt: row.expiresAt,
      multipartUploadId: row.multipartUploadId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
