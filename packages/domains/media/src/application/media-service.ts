import crypto from "node:crypto";
import { StorageRegistry, StorageProvider } from "@vibress/storage-core";
import { AuditRepository } from "@vibress/audit";
import { MediaRepository, ListMediaFilter } from "../domain/repository";
import {
  MediaAsset,
  MediaLimitsConfig,
  MediaReferenceSummary,
  UploadMediaInput,
} from "../domain/asset";
import { validateAndDetectFile } from "../domain/file-validator";
import {
  MediaInUseError,
  MediaNotFoundError,
  MediaStorageError,
  MediaUploadFailedError,
} from "../domain/errors";

/** Validate provider and stored metadata URLs before they reach public DTOs.
 * Relative host-owned URLs and HTTPS/HTTP CDN URLs are supported; executable,
 * protocol-relative, credential-bearing and transient URLs are not.
 */
export function isSafeMediaAssetUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value || value !== value.trim() ||
      value.length > 8192) {
    return false;
  }
  // Explicit code-point checks avoid accidentally accepting controls or
  // backslashes, without a broad regex matching unsafe URL characters.
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || (code >= 127 && code <= 159) || code === 92) {
      return false;
    }
  }
  if (value.startsWith("//")) return false;
  if (value.startsWith("/")) {
    return !/(?:^|\/)\.\.?($|\/)/.test(value.split(/[?#]/, 1)[0] || "");
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    try {
      const parsed = new URL(value);
      return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        Boolean(parsed.hostname) && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  }
  // Preserve legitimate relative media paths while excluding URL tricks.
  return !value.includes(":") && !value.startsWith("#") && !value.startsWith("?") &&
    !value.split("/").some((segment) => segment === "..");
}

import type { MediaStorageRouting, MediaUploadJournal } from "./media-upload-journal";

export class MediaService {
  constructor(
    private mediaRepo: MediaRepository,
    private storageRegistry: StorageRegistry,
    private auditRepo?: AuditRepository,
    private limitsConfig?: MediaLimitsConfig,
    private routing?: MediaStorageRouting,
    private writeJournal?: MediaUploadJournal,
  ) {}

  resolveProviderForAsset(
    storageProviderName?: string | null,
  ): StorageProvider | null {
    if (
      storageProviderName &&
      this.storageRegistry?.hasProvider?.(storageProviderName)
    ) {
      return this.storageRegistry.getProvider(storageProviderName);
    }
    if (!storageProviderName) {
      return this.storageRegistry?.getActiveProvider?.() ?? null;
    }
    return null;
  }

  private async providerForStoredAsset(name: string | null | undefined): Promise<StorageProvider | null> {
    return this.routing ? this.routing.resolveAssetProvider(name) : this.resolveProviderForAsset(name);
  }

  async getMediaUrl(asset: MediaAsset): Promise<string | null> {
    const provider = await this.providerForStoredAsset(asset.storageProvider);
    if (provider) {
      const url = await provider.getUrl(asset.storageKey);
      return isSafeMediaAssetUrl(url) ? url : null;
    }

    // Deliberate fallback for external providers (e.g. Unsplash canonical metadata)
    const unsplashUrl =
      (asset.metadata as Record<string, any> | null)?.unsplash?.urls?.regular ||
      (asset.metadata as Record<string, any> | null)?.unsplash?.urls?.small ||
      (asset.metadata as Record<string, any> | null)?.unsplash?.urls?.thumb ||
      (asset.metadata as Record<string, any> | null)?.sourceUrl ||
      (asset.metadata as Record<string, any> | null)?.url;

    if (isSafeMediaAssetUrl(unsplashUrl)) {
      return unsplashUrl;
    }

    if (asset.storageProvider === "unsplash" && asset.storageKey) {
      const cleanKey = asset.storageKey.replace(/^media\//, "");
      return `https://images.unsplash.com/${cleanKey}?w=1200&auto=format&fit=crop&q=80`;
    }

    // Safe structured diagnostic without exposing secrets
    console.warn(
      JSON.stringify({
        level: "warn",
        message: "Storage provider unavailable for media asset",
        mediaId: asset.id,
        storageProvider: asset.storageProvider,
        storageKey: asset.storageKey,
      }),
    );

    return null;
  }

  async uploadMedia(
    input: UploadMediaInput,
    actorId?: string,
    publicationId?: string,
  ): Promise<MediaAsset> {
    const validated = validateAndDetectFile(input, this.limitsConfig);
    if (this.writeJournal) {
      return this.writeJournal.upload({
        validated, bytes: input.buffer, publicationId: input.publicationId || publicationId || "pub_default",
        actorId: actorId || input.uploadedBy || null, idempotencyKey: input.idempotencyKey,
      });
    }
    const write = (provider: StorageProvider) =>
      this.uploadToProvider(provider, validated, input, actorId, publicationId);
    return this.routing ? this.routing.withActiveProvider(write) : write(this.storageRegistry.getActiveProvider());
  }

  private async uploadToProvider(
    storageProvider: StorageProvider,
    validated: ReturnType<typeof validateAndDetectFile>,
    input: UploadMediaInput,
    actorId?: string,
    publicationId?: string,
  ): Promise<MediaAsset> {
    const assetId = crypto.randomUUID();
    const storageKey = `media/${assetId}/${validated.originalFilename}`;

    let storedObject;
    try {
      storedObject = await storageProvider.put({
        key: storageKey,
        body: input.buffer,
        contentType: validated.mimeType,
      });
    } catch (error) {
      throw new MediaStorageError((error as Error).message);
    }

    let asset: MediaAsset;
    try {
      asset = await this.mediaRepo.create({
        id: assetId,
        publicationId: input.publicationId || publicationId || "pub_default",
        storageProvider: storageProvider.name,
        storageKey: storedObject.key,
        originalFilename: validated.originalFilename,
        displayName: validated.displayName,
        mimeType: validated.mimeType,
        extension: validated.extension,
        sizeBytes: validated.sizeBytes,
        checksum: validated.checksum,
        assetType: validated.assetType,
        width: validated.width,
        height: validated.height,
        durationMs: null,
        metadata: null,
        uploadedBy: input.uploadedBy || actorId || null,
      });
    } catch (dbError) {
      // COMPENSATION: If DB insert fails, cleanup stored object in storage provider
      try {
        await storageProvider.delete(storageKey);
      } catch {
        // ignore cleanup error
      }
      throw new MediaUploadFailedError((dbError as Error).message);
    }

    if (this.auditRepo) {
      const uploader = actorId || input.uploadedBy || undefined;
      await this.auditRepo.record({
        actorUserId: uploader,
        action: "media.uploaded",
        targetType: "media",
        targetId: asset.id,
        metadata: {
          mimeType: asset.mimeType,
          sizeBytes: asset.sizeBytes,
          assetType: asset.assetType,
          displayName: asset.displayName,
        },
      });
    }

    return asset;
  }

  async getMediaById(id: string, publicationId?: string): Promise<MediaAsset> {
    const asset = await this.mediaRepo.findById(id, publicationId);
    if (!asset) {
      throw new MediaNotFoundError(id);
    }
    return asset;
  }

  async canStreamLocalMedia(storageKey: string, publicationId: string): Promise<boolean> {
    const asset = await this.mediaRepo.findByStorageKey(storageKey, undefined, { includeDeleted: true });
    if (!asset) {
      // An unpublished or expired reservation is not a legacy file.
      if (await this.writeJournal?.isManagedKey(storageKey)) return false;
      // Files that predate the media catalog belong to the original site.
      return publicationId === "pub_default";
    }
    return asset.publicationId === publicationId && asset.storageProvider === "local" && !asset.deletedAt;
  }

  async listMedia(
    filter?: ListMediaFilter,
  ): Promise<{ items: MediaAsset[]; total: number }> {
    return this.mediaRepo.list(filter);
  }

  async updateMediaMetadata(
    id: string,
    updates: {
      displayName?: string | undefined;
      metadata?: Record<string, unknown> | undefined;
    },
    actorId?: string,
    publicationId?: string,
  ): Promise<MediaAsset> {
    await this.getMediaById(id, publicationId);

    const repoUpdate: {
      displayName?: string;
      metadata?: Record<string, unknown>;
    } = {};
    if (updates.displayName !== undefined)
      repoUpdate.displayName = updates.displayName;
    if (updates.metadata !== undefined) repoUpdate.metadata = updates.metadata;

    const updated = await this.mediaRepo.update(id, repoUpdate, publicationId);

    if (this.auditRepo && actorId) {
      await this.auditRepo.record({
        actorUserId: actorId,
        action: "media.updated",
        targetType: "media",
        targetId: id,
        metadata: {
          displayName: updated.displayName,
        },
      });
    }

    return updated;
  }

  async updateFocalPoint(
    id: string,
    focalPoint: { x: number; y: number },
    actorId?: string,
    publicationId?: string,
  ): Promise<MediaAsset> {
    const asset = await this.getMediaById(id, publicationId);
    const existingMeta = (asset.metadata as Record<string, unknown>) || {};
    const clampedFocalPoint = {
      x: Math.max(0, Math.min(1, focalPoint.x)),
      y: Math.max(0, Math.min(1, focalPoint.y)),
    };

    return this.updateMediaMetadata(
      id,
      {
        metadata: {
          ...existingMeta,
          focalPoint: clampedFocalPoint,
        },
      },
      actorId,
      publicationId,
    );
  }

  async deleteMedia(id: string, actorId?: string, publicationId?: string): Promise<void> {
    const asset = await this.getMediaById(id, publicationId);

    const refCount = await this.mediaRepo.countReferences(id);
    if (refCount > 0) {
      throw new MediaInUseError(id, refCount);
    }

    const provider = await this.providerForStoredAsset(asset.storageProvider);
    await this.mediaRepo.delete(id, publicationId);

    // Never use the current write destination to delete an older asset.
    if (provider) {
      try {
        await provider.delete(asset.storageKey);
      } catch {
        // ignore storage cleanup error if object is already missing
      }
    }

    if (this.auditRepo && actorId) {
      await this.auditRepo.record({
        actorUserId: actorId,
        action: "media.deleted",
        targetType: "media",
        targetId: id,
        metadata: {
          displayName: asset.displayName,
          mimeType: asset.mimeType,
          storageProvider: provider?.name ?? asset.storageProvider ?? "unknown",
        },
      });
    }
  }

  async getMediaReferences(id: string, publicationId?: string): Promise<MediaReferenceSummary> {
    await this.getMediaById(id, publicationId);
    return this.mediaRepo.getReferences(id);
  }

  async updateResourceMediaReferences(
    resourceType: string,
    resourceId: string,
    mediaIdsWithPaths: Array<{ mediaId: string; fieldPath?: string }>,
  ): Promise<void> {
    await this.mediaRepo.replaceResourceReferences(
      resourceType,
      resourceId,
      mediaIdsWithPaths,
    );
  }
}
