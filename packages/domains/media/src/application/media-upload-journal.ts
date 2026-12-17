import { createHash, randomUUID } from "node:crypto";
import { getDb, isInsideTransaction, mediaUploadIntents, runInTransaction } from "@vibress/database";
import type { AuditRepository } from "@vibress/audit";
import { StorageError, storageInstallationId, type StorageProvider, type VerifiedObject } from "@vibress/storage-core";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { MediaAsset } from "../domain/asset";
import type { MediaRepository } from "../domain/repository";
import type { ValidatedFileResult } from "../domain/file-validator";
import { MediaError, MediaStorageError } from "../domain/errors";

export interface MediaStorageRouting {
  withActiveProvider<T>(write: (provider: StorageProvider, configId: string | null, revision: Date | null) => Promise<T>): Promise<T>;
  resolveAssetProvider(name: string | null | undefined): Promise<StorageProvider | null>;
}

type Intent = typeof mediaUploadIntents.$inferSelect;

/**
 * The intent commits before the first external write. A lost COMMIT response is
 * handled exactly like a failed response: never compensate by deleting bytes.
 * A later caller or worker locks the same row and examines committed state.
 */
export class MediaUploadJournal {
  constructor(
    private readonly assets: MediaRepository,
    private readonly routing: MediaStorageRouting,
    private readonly audit?: AuditRepository,
    private readonly publishTransaction: typeof runInTransaction = runInTransaction,
  ) {}

  async upload(input: {
    validated: ValidatedFileResult;
    bytes: Buffer;
    publicationId: string;
    actorId: string | null;
    idempotencyKey?: string | undefined;
  }): Promise<MediaAsset> {
    if (isInsideTransaction()) throw new Error("An upload reservation must commit before object I/O");
    const { validated, bytes, publicationId, actorId, idempotencyKey } = input;
    const installationId = storageInstallationId();
    if (idempotencyKey !== undefined && !/^[\w.-]{1,128}$/.test(idempotencyKey)) {
      throw new MediaError("Invalid media idempotency key", "MEDIA_IDEMPOTENCY_KEY_INVALID");
    }
    const requestKey = idempotencyKey === undefined ? null : createHash("sha256")
      .update(JSON.stringify([installationId, publicationId, actorId, idempotencyKey])).digest("hex");
    const id = await this.routing.withActiveProvider(async (provider, configurationId, revision) => {
      const storageConfigurationId = provider.name === "local" ? null : configurationId;
      const configurationRevision = storageConfigurationId ? revision : null;
      const uid = randomUUID();
      const [inserted] = await getDb().insert(mediaUploadIntents).values({
        id: uid, installationId, publicationId, actorId, requestKey, storageConfigurationId, configurationRevision,
        storageKey: `media/${uid}/${validated.originalFilename}`,
        name: validated.originalFilename, displayName: validated.displayName, mimeType: validated.mimeType,
        extension: validated.extension, assetType: validated.assetType, sizeBytes: validated.sizeBytes,
        sha256: validated.checksum, width: validated.width, height: validated.height,
      }).onConflictDoNothing({ target: mediaUploadIntents.requestKey }).returning({ id: mediaUploadIntents.id });
      if (inserted) return inserted.id;
      if (!requestKey) throw new Error("Unable to reserve media upload identity");
      const [existing] = await getDb().select().from(mediaUploadIntents).where(eq(mediaUploadIntents.requestKey, requestKey));
      if (!existing || existing.installationId !== installationId || existing.publicationId !== publicationId ||
          existing.actorId !== actorId || existing.sha256 !== validated.checksum || existing.sizeBytes !== validated.sizeBytes ||
          existing.name !== validated.originalFilename || existing.mimeType !== validated.mimeType ||
          existing.displayName !== validated.displayName) {
        throw new MediaError("The idempotency key was used for a different upload", "MEDIA_IDEMPOTENCY_CONFLICT");
      }
      return existing.id;
    });
    const asset = await this.publishTransaction(async () => {
      await getDb().execute(sql`SET LOCAL lock_timeout = '5s'`);
      const [intent] = await getDb().select().from(mediaUploadIntents).where(and(
        eq(mediaUploadIntents.id, id), eq(mediaUploadIntents.installationId, installationId),
        eq(mediaUploadIntents.publicationId, publicationId),
      )).for("update");
      if (!intent) throw new Error("Reserved media upload was not found");
      if (intent.state === "published") return this.assets.findById(id, publicationId);
      if (intent.state !== "pending" || intent.expiresAt <= new Date()) return null;
      return this.reconcileLocked(intent, bytes);
    });
    if (!asset) throw new MediaError("The reserved upload can no longer be published", "MEDIA_IDEMPOTENCY_CONFLICT");
    return asset;
  }

  /** One row per transaction; two workers can sweep without duplicate writes. */
  async recoverOne(): Promise<boolean> {
    if (isInsideTransaction()) throw new Error("Recovery must own the media intent transaction");
    let attemptedId: string | undefined;
    try {
      return await runInTransaction(async () => {
        const [intent] = await getDb().select().from(mediaUploadIntents).where(and(
          eq(mediaUploadIntents.installationId, storageInstallationId()),
          inArray(mediaUploadIntents.state, ["pending", "expired"]), lte(mediaUploadIntents.nextAttemptAt, sql`now()`),
        )).orderBy(mediaUploadIntents.nextAttemptAt, mediaUploadIntents.id).limit(1).for("update", { skipLocked: true });
        if (!intent) return false;
        attemptedId = intent.id;
        if (intent.state === "expired" || intent.expiresAt <= new Date()) {
          await this.cleanupLocked(intent);
        } else {
          await this.reconcileLocked(intent);
        }
        await this.defer(intent.id);
        return true;
      });
    } catch (error) {
      // A provider failure should not starve other intents. The conditional
      // deferral cannot change a concurrently committed publication.
      if (attemptedId) await this.defer(attemptedId);
      throw error;
    }
  }

  async isManagedKey(key: string): Promise<boolean> {
    const [row] = await getDb().select({ id: mediaUploadIntents.id }).from(mediaUploadIntents)
      .where(eq(mediaUploadIntents.storageKey, key)).limit(1);
    return row !== undefined;
  }

  private async defer(id: string): Promise<void> {
    await getDb().update(mediaUploadIntents).set({
      nextAttemptAt: sql`now() + CASE WHEN ${mediaUploadIntents.state} = 'expired' THEN interval '1 day' ELSE interval '2 minutes' END`,
    }).where(and(eq(mediaUploadIntents.id, id), inArray(mediaUploadIntents.state, ["pending", "expired"])));
  }

  private async withProvider(intent: Intent): Promise<StorageProvider & Required<Pick<StorageProvider, "verifyObject">>> {
    const provider = await this.routing.resolveAssetProvider(intent.storageConfigurationId ?? "local");
    if (!provider?.verifyObject || provider.name !== (intent.storageConfigurationId ?? "local")) {
      throw new MediaStorageError("The reserved storage destination is unavailable");
    }
    return provider as StorageProvider & Required<Pick<StorageProvider, "verifyObject">>;
  }

  private ownsBytes(intent: Intent, object: VerifiedObject): boolean {
    return object.sha256 === intent.sha256 && object.size === intent.sizeBytes &&
      (intent.storageConfigurationId === null || (
        object.contentType === intent.mimeType && object.metadata?.["vibress-upload-id"] === intent.id));
  }

  private async readStored(provider: StorageProvider & Required<Pick<StorageProvider, "verifyObject">>, intent: Intent) {
    try {
      return await provider.verifyObject(intent.storageKey, intent.sizeBytes);
    } catch {
      throw new MediaStorageError("The reserved object could not be verified");
    }
  }

  private async reconcileLocked(intent: Intent, bytes?: Buffer): Promise<MediaAsset | null> {
    const provider = await this.withProvider(intent);
    if (await this.assets.findByStorageKey(intent.storageKey, undefined, { includeDeleted: true })) {
      throw new MediaStorageError("The reserved storage key already has a catalog reference");
    }
    let object = await this.readStored(provider, intent);
    if (!object && bytes) {
      try {
        await provider.put({ key: intent.storageKey, body: bytes, contentType: intent.mimeType,
          ifAbsent: true, metadata: { "vibress-upload-id": intent.id } });
      } catch {
        // Even a provider error can represent a committed write. Do not undo it.
        throw new MediaStorageError("The reserved object write was not confirmed; retry the upload");
      }
      object = await this.readStored(provider, intent);
    }
    if (!object) return null;
    if (!this.ownsBytes(intent, object)) throw new MediaStorageError("Stored bytes do not match the reservation");
    const asset = await this.assets.create({
      id: intent.id, publicationId: intent.publicationId, storageProvider: provider.name, storageKey: intent.storageKey,
      originalFilename: intent.name, displayName: intent.displayName, mimeType: intent.mimeType, extension: intent.extension,
      sizeBytes: intent.sizeBytes, checksum: intent.sha256, assetType: intent.assetType,
      width: intent.width, height: intent.height, uploadedBy: intent.actorId,
    });
    await this.audit?.record({
      actorUserId: intent.actorId ?? undefined, action: "media.uploaded", targetType: "media", targetId: asset.id,
      metadata: { mimeType: asset.mimeType, sizeBytes: asset.sizeBytes, assetType: asset.assetType, displayName: asset.displayName },
    });
    await getDb().update(mediaUploadIntents).set({ state: "published" }).where(eq(mediaUploadIntents.id, intent.id));
    return asset;
  }

  private async cleanupLocked(intent: Intent): Promise<void> {
    if (await this.assets.findByStorageKey(intent.storageKey, undefined, { includeDeleted: true })) return;
    const provider = await this.withProvider(intent);
    const object = await this.readStored(provider, intent);
    if (object && this.ownsBytes(intent, object)) {
      if (intent.storageConfigurationId === null) {
        // The managed local root has no other writer. The row lock rules out
        // publishing this reserved key while cleanup is in progress.
        await provider.delete(intent.storageKey);
      } else if (object.etag && provider.deleteIfMatch) {
        await provider.deleteIfMatch(intent.storageKey, object.etag);
      } else {
        throw new StorageError("Provider cannot discard the verified object conditionally", "STORAGE_ERROR");
      }
    }
    // Keep a tombstone: a timed-out provider operation could materialize late.
    await getDb().update(mediaUploadIntents).set({ state: "expired" }).where(eq(mediaUploadIntents.id, intent.id));
  }
}
