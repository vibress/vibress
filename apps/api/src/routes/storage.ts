import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDb, runInTransaction } from "@vibress/database";
import { sql } from "drizzle-orm";
import {
  CreateStorageConfigurationInputSchema,
  UpdateStorageConfigurationInputSchema,
  InitiateDirectUploadInputSchema,
  CompleteDirectUploadInputSchema,
  InitiateMultipartUploadInputSchema,
  SignMultipartPartInputSchema,
  CompleteMultipartUploadInputSchema,
} from "@vibress/api-contracts";
import { storageService, mediaService } from "../services";
import {
  requireStaffSession,
  requirePermission,
  validateOrigin,
} from "../middleware/auth";
import {
  DEFAULT_MEDIA_LIMITS,
  MediaError,
  validateAndDetectFile,
  validateMediaMetadata,
} from "@vibress/media";
import { StorageError, storageInstallationId } from "@vibress/storage-core";
import type { UploadSession } from "@vibress/storage-domain";
import crypto from "node:crypto";
import { rateLimitConfig } from "../constants/rate-limits";

type CodedError = Error & { code?: string };

type UploadResult = { code: number; payload: unknown };
type DeferredUploadReply = { status(code: number): { send(payload: unknown): UploadResult } };

// Lock the session until its asset and final state commit before replying.
function transactionalUpload(work: (request: FastifyRequest, reply: DeferredUploadReply) => Promise<UploadResult>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await runInTransaction(() => work(request, {
      status: (code) => ({ send: (payload) => ({ code, payload }) }),
    }));
    return reply.status(result.code).send(result.payload);
  };
}

function asCodedError(err: unknown): CodedError {
  if (err instanceof Error) return err as CodedError;
  return new Error(
    typeof err === "string" ? err : "Unknown error",
  ) as CodedError;
}

const MULTIPART_PART_BYTES = 5 * 1024 * 1024;

function maxBytesForAssetType(assetType: string): number {
  if (assetType === "image") return DEFAULT_MEDIA_LIMITS.maxImageSize;
  if (assetType === "audio") return DEFAULT_MEDIA_LIMITS.maxAudioSize;
  if (assetType === "video") return DEFAULT_MEDIA_LIMITS.maxVideoSize;
  return DEFAULT_MEDIA_LIMITS.maxFileSize;
}

type StorageConnectionTestBody = {
  id?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  credentials?: { accessKeyId?: string; secretAccessKey?: string };
  providerType?: string;
  region?: string;
  bucket?: string;
  endpoint?: string;
  publicBaseUrl?: string;
  forcePathStyle?: boolean;
};

// Access the storage service's internal repository (used for upload session lifecycle)
function storageRepoOf(svc: typeof storageService) {
  return (
    svc as unknown as {
      storageRepo: import("@vibress/storage-domain").DrizzleStorageRepository;
    }
  ).storageRepo;
}
function mediaRepoOf(svc: typeof mediaService) {
  return (
    svc as unknown as {
      mediaRepo: import("@vibress/media").DrizzleMediaRepository;
    }
  ).mediaRepo;
}

function uploadError(req: FastifyRequest, code: number, errorCode: string, message: string): UploadResult {
  return { code, payload: { errors: [{ code: errorCode, message, requestId: req.id }] } };
}

function validateUploadSession(req: FastifyRequest, session: UploadSession | null, multipart: boolean): UploadResult | null {
  if (!session || Boolean(session.multipartUploadId) !== multipart) {
    return uploadError(req, 404, multipart ? "STORAGE_MULTIPART_INVALID" : "STORAGE_UPLOAD_INVALID", "Upload session not found");
  }
  if (session.actorId !== req.user!.id) return uploadError(req, 403, "FORBIDDEN", "Upload session belongs to another user");
  if (session.publicationId !== (req.publicationContext?.publicationId || "pub_default") ||
      session.installationId !== storageInstallationId() || !session.configurationRevision || !session.storageConfigurationId) {
    return uploadError(req, 409, "STORAGE_UPLOAD_DESTINATION_UNAVAILABLE", "This upload has no verifiable storage destination. Start a new upload.");
  }
  if (session.state === "verified") return null;
  if (session.state !== "pending") return uploadError(req, 400, "STORAGE_UPLOAD_INVALID", "Upload session is no longer pending");
  if (session.expiresAt.getTime() <= Date.now()) return uploadError(req, 400, "STORAGE_UPLOAD_EXPIRED", "Upload session has expired");
  return null;
}

async function finalizeUpload(
  req: FastifyRequest, id: string, multipart: boolean, parts?: { partNumber: number; etag: string }[],
): Promise<UploadResult> {
  const repo = storageRepoOf(storageService);
  const publicationId = req.publicationContext?.publicationId || "pub_default";
  const readLocked = async () => {
    await getDb().execute(sql`SET LOCAL lock_timeout = '5s'`);
    return repo.findUploadSessionById(id, true);
  };
  // Persist the chosen manifest before S3 consumes the upload ID. A retry
  // inspects the same staging key, not a different provider or manifest.
  if (multipart && parts) {
    const manifest = [...parts].sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => ({ partNumber: part.partNumber, etag: part.etag.replace(/^"|"$/g, "") }));
    if (manifest.some((part, index) => part.partNumber !== index + 1 || !part.etag)) {
      return uploadError(req, 400, "STORAGE_MULTIPART_INVALID", "Multipart parts must be contiguous and unique");
    }
    const error = await runInTransaction(async () => {
      const session = await readLocked();
      const invalid = validateUploadSession(req, session, true);
      if (!session || invalid) return invalid;
      if (manifest.length !== Math.ceil(session.expectedSize / MULTIPART_PART_BYTES)) {
        return uploadError(req, 400, "STORAGE_MULTIPART_INVALID", "Multipart manifest does not match the reserved part count");
      }
      if (session.multipartParts && JSON.stringify(session.multipartParts.map((p) => [p.partNumber, p.etag])) !==
          JSON.stringify(manifest.map((p) => [p.partNumber, p.etag]))) {
        return uploadError(req, 409, "STORAGE_MULTIPART_INVALID", "This upload already has a different completion manifest");
      }
      if (session.state === "pending" && !session.multipartParts) await repo.reserveMultipartParts(id, manifest);
      return null;
    });
    if (error) return error;
  }

  return runInTransaction(async () => {
    const session = await readLocked();
    const invalid = validateUploadSession(req, session, multipart);
    if (!session || invalid) return invalid ?? uploadError(req, 404, "STORAGE_UPLOAD_INVALID", "Upload session not found");
    const match = /^media\/\.upload-staging\/([a-f0-9-]{36})\/([^/]+)$/.exec(session.storageKey);
    if (!match) return uploadError(req, 409, "STORAGE_UPLOAD_DESTINATION_UNAVAILABLE", "This legacy upload must be restarted.");
    const assetId = match[1]!;
    const finalKey = `media/${assetId}/${match[2]}`;
    const assets = mediaRepoOf(mediaService);
    if (session.state === "verified") {
      const asset = await assets.findById(assetId, publicationId);
      if (asset?.storageKey === finalKey && asset.storageProvider === session.storageConfigurationId) {
        return { code: 200, payload: { media: asset } };
      }
      return uploadError(req, 409, "STORAGE_UPLOAD_INVALID", "The completed upload is no longer available");
    }

    const provider = await storageService.resolveSessionProvider(session, publicationId);
    if (!provider) {
      return uploadError(req, 409, "STORAGE_UPLOAD_DESTINATION_UNAVAILABLE", "The stored destination cannot verify and publish the upload");
    }
    const rejectStaged = async (errorCode: string, message: string, etag?: string) => {
      await repo.updateUploadSessionState(id, "failed");
      if (
        etag &&
        provider.deleteIfMatch &&
        session.storageKey.startsWith("media/.upload-staging/") &&
        !(await assets.findByStorageKey(session.storageKey, undefined, { includeDeleted: true })) &&
        !(await assets.findByStorageKey(finalKey, undefined, { includeDeleted: true }))
      ) {
        await provider.deleteIfMatch(session.storageKey, etag).catch(() => {});
      }
      return uploadError(req, 400, errorCode, message);
    };
    if (!provider.verifyObject || !provider.publishVerifiedUpload) {
      return rejectStaged("STORAGE_SIGNATURE_UNSUPPORTED", "The stored destination cannot verify and publish the upload");
    }
    const limit = Math.min(session.expectedSize, maxBytesForAssetType(session.assetType));
    // SVG policy inspects the whole file. All image uploads are bounded by
    // the image ceiling; other types retain only their signature sample.
    const sample = session.assetType === "image" ? limit : 513;
    let stagedEtag: string | undefined;
    try {
      let staged = await provider.verifyObject(session.storageKey, limit, sample);
      if (!staged && session.multipartUploadId) {
        if (!provider.completeMultipartUpload || !session.multipartParts?.length) {
          return uploadError(req, 400, "STORAGE_MULTIPART_INVALID", "Multipart completion manifest is missing");
        }
        try {
          await provider.completeMultipartUpload({
            key: session.storageKey, uploadId: session.multipartUploadId, parts: session.multipartParts,
          });
        } catch {
          // A timeout or a consumed upload ID does not prove that S3 failed
          // to complete the object. The bounded read below is authoritative.
        }
        staged = await provider.verifyObject(session.storageKey, limit, sample);
        if (!staged) return uploadError(req, 503, "STORAGE_READ_UNAVAILABLE", "Multipart completion has not been confirmed; retry");
      }
      if (!staged) return uploadError(req, 400, "STORAGE_UPLOAD_INVALID", "Upload object missing in storage");
      stagedEtag = staged.etag;
      if (staged.size !== session.expectedSize || !staged.etag) {
        return rejectStaged("STORAGE_UPLOAD_INVALID", "Stored upload size or identity does not match its reservation", staged.etag);
      }
      if (multipart && staged.metadata?.["vibress-upload-id"] !== id) {
        return rejectStaged("STORAGE_UPLOAD_INVALID", "Stored upload does not belong to this session", staged.etag);
      }
      const validated = validateAndDetectFile({
        filename: session.originalFilename, mimeType: session.declaredMime, buffer: staged.sample,
      });
      if (validated.assetType !== session.assetType ||
          (validated.mimeType === "image/svg+xml" && staged.sample.length !== staged.size)) {
        return rejectStaged("MEDIA_MIME_MISMATCH", "Stored content does not match the reserved media type", staged.etag);
      }
      if (await assets.findByStorageKey(finalKey, undefined, { includeDeleted: true })) {
        return uploadError(req, 409, "STORAGE_UPLOAD_INVALID", "The reserved object already has a catalog reference");
      }
      let published = await provider.verifyObject(finalKey, limit);
      if (!published) {
        await provider.publishVerifiedUpload({
          sourceKey: session.storageKey, key: finalKey, etag: staged.etag, size: staged.size,
          sha256: staged.sha256, contentType: validated.mimeType, uploadId: id,
        });
        published = await provider.verifyObject(finalKey, limit);
      }
      if (!published || published.size !== staged.size || published.sha256 !== staged.sha256 ||
          published.contentType !== validated.mimeType || published.metadata?.["vibress-upload-id"] !== id) {
        return uploadError(req, 409, "STORAGE_UPLOAD_INVALID", "Published object does not match the verified upload");
      }
      const media = await assets.create({
        id: assetId, publicationId, storageProvider: provider.name, storageKey: finalKey,
        originalFilename: validated.originalFilename, displayName: validated.displayName,
        mimeType: validated.mimeType, extension: validated.extension, assetType: validated.assetType,
        sizeBytes: published.size, checksum: published.sha256, width: validated.width, height: validated.height,
        uploadedBy: session.actorId,
      });
      await repo.updateUploadSessionState(id, "verified");
      return { code: 201, payload: { media } };
    } catch (error) {
      if (error instanceof MediaError) return rejectStaged(error.code, error.message, stagedEtag);
      if (error instanceof StorageError) {
        if (error.code === "STORAGE_OBJECT_TOO_LARGE") return rejectStaged("MEDIA_TOO_LARGE", "Stored upload exceeds its declared size", stagedEtag);
        return uploadError(req, 503, "STORAGE_READ_UNAVAILABLE", "The reserved storage destination could not confirm the upload; retry");
      }
      throw error; // DB rollback or ambiguous commit never triggers object deletion.
    }
  });
}

export async function storageRoutes(fastify: FastifyInstance) {
  // List storage configurations
  fastify.get("/storage/configurations", {
    preHandler: [requireStaffSession, requirePermission("storage.read")],
    handler: async (req, reply) => {
      const configs = await storageService.listConfigurations();
      const sanitized = configs.map((c) => ({
        id: c.id,
        name: c.name,
        providerType: c.providerType,
        endpoint: c.endpoint,
        region: c.region,
        bucket: c.bucket,
        publicBaseUrl: c.publicBaseUrl,
        forcePathStyle: c.forcePathStyle,
        isActive: c.isActive,
        hasCredentials: !!c.encryptedCredentials,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }));

      return reply.status(200).send({ configurations: sanitized });
    },
  });

  // Create storage configuration
  fastify.post("/storage/configurations", {
    preHandler: [
      requireStaffSession,
      requirePermission("storage.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const parseResult = CreateStorageConfigurationInputSchema.safeParse(
        req.body,
      );
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: parseResult.error.issues[0]?.message || "Invalid input",
              requestId: req.id,
            },
          ],
        });
      }

      const { accessKeyId, secretAccessKey, ...rest } = parseResult.data;
      const config = await storageService.createConfiguration(
        {
          ...rest,
          credentials: { accessKeyId, secretAccessKey },
        },
        req.user!.id,
      );

      return reply.status(201).send({
        configuration: {
          id: config.id,
          name: config.name,
          providerType: config.providerType,
          endpoint: config.endpoint,
          region: config.region,
          bucket: config.bucket,
          publicBaseUrl: config.publicBaseUrl,
          forcePathStyle: config.forcePathStyle,
          isActive: config.isActive,
          hasCredentials: true,
          createdAt: config.createdAt,
          updatedAt: config.updatedAt,
        },
      });
    },
  });

  // Update storage configuration
  fastify.patch("/storage/configurations/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("storage.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const parseResult = UpdateStorageConfigurationInputSchema.safeParse(
        req.body,
      );
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: parseResult.error.issues[0]?.message || "Invalid input",
              requestId: req.id,
            },
          ],
        });
      }

      const { accessKeyId, secretAccessKey, ...rest } = parseResult.data;
      const credentials: Record<string, string> = {};
      if (accessKeyId) credentials.accessKeyId = accessKeyId;
      if (secretAccessKey) credentials.secretAccessKey = secretAccessKey;

      try {
        const updated = await storageService.updateConfiguration(
          id,
          {
            ...rest,
            credentials:
              Object.keys(credentials).length > 0 ? credentials : undefined,
          },
          req.user!.id,
        );

        return reply.status(200).send({
          configuration: {
            id: updated.id,
            name: updated.name,
            providerType: updated.providerType,
            endpoint: updated.endpoint,
            region: updated.region,
            bucket: updated.bucket,
            publicBaseUrl: updated.publicBaseUrl,
            forcePathStyle: updated.forcePathStyle,
            isActive: updated.isActive,
            hasCredentials: !!updated.encryptedCredentials,
            createdAt: updated.createdAt,
            updatedAt: updated.updatedAt,
          },
        });
      } catch (err) {
        const e = asCodedError(err);
        if (e.code === "STORAGE_CONFIGURATION_NOT_FOUND") {
          return reply.status(404).send({
            errors: [
              {
                code: "STORAGE_CONFIGURATION_NOT_FOUND",
                message: e.message,
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Test connection
  fastify.post("/storage/test", {
    preHandler: [
      requireStaffSession,
      requirePermission("storage.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const body = (req.body ?? {}) as StorageConnectionTestBody;
      try {
        const input: Parameters<typeof storageService.testConnection>[0] =
          "id" in body && body.id
            ? { id: body.id }
            : ({
                ...body,
                credentials: {
                  accessKeyId:
                    body.accessKeyId || body.credentials?.accessKeyId,
                  secretAccessKey:
                    body.secretAccessKey || body.credentials?.secretAccessKey,
                },
              } as Parameters<typeof storageService.testConnection>[0]);
        const result = await storageService.testConnection(input, req.user!.id);
        return reply.status(200).send({ result });
      } catch (err) {
        const e = asCodedError(err);
        return reply.status(400).send({
          errors: [
            {
              code: e.code || "STORAGE_CONNECTION_FAILED",
              message: e.message || "Connection test failed",
              requestId: req.id,
            },
          ],
        });
      }
    },
  });

  // Activate storage configuration
  fastify.post("/storage/configurations/:id/activate", {
    preHandler: [
      requireStaffSession,
      requirePermission("storage.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const activated = await storageService.activateConfiguration(
          id,
          req.user!.id,
        );
        return reply.status(200).send({
          activeConfiguration: {
            id: activated.id,
            name: activated.name,
            providerType: activated.providerType,
            bucket: activated.bucket,
            isActive: true,
          },
        });
      } catch (err) {
        const e = asCodedError(err);
        return reply.status(400).send({
          errors: [
            {
              code: e.code || "STORAGE_CONFIGURATION_INVALID",
              message: e.message || "Activation failed",
              requestId: req.id,
            },
          ],
        });
      }
    },
  });

  // Delete configuration
  fastify.post("/storage/activate-local", {
    preHandler: [
      requireStaffSession,
      requirePermission("storage.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      await storageService.activateLocal(req.user!.id);
      return reply.status(200).send({ providerName: "local" });
    },
  });

  fastify.delete("/storage/configurations/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("storage.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        await storageService.deleteConfiguration(id, req.user!.id);
        return reply.status(200).send({ success: true });
      } catch (err) {
        const e = asCodedError(err);
        if (e.code === "STORAGE_PROVIDER_IN_USE") {
          return reply.status(409).send({
            errors: [
              {
                code: "STORAGE_PROVIDER_IN_USE",
                message: e.message,
                requestId: req.id,
              },
            ],
          });
        }
        if (e.code === "STORAGE_CONFIGURATION_NOT_FOUND") {
          return reply.status(404).send({
            errors: [
              {
                code: "STORAGE_CONFIGURATION_NOT_FOUND",
                message: e.message,
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Direct Upload: Initiate
  fastify.post("/media/uploads/direct/initiate", {
    config: rateLimitConfig(60),
    preHandler: [
      requireStaffSession,
      requirePermission("media.upload"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const parseResult = InitiateDirectUploadInputSchema.safeParse(req.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: parseResult.error.issues[0]?.message || "Invalid input",
              requestId: req.id,
            },
          ],
        });
      }

      // Pre-validate file metadata (size, mime safety, extension) without dummy buffers
      const inputData = parseResult.data;
      try {
        validateMediaMetadata(
          inputData.originalFilename,
          inputData.declaredMime,
          inputData.expectedSize,
        );
      } catch (validationErr) {
        const ve = asCodedError(validationErr);
        return reply.status(400).send({
          errors: [
            {
              code: ve.code || "MEDIA_INVALID_FILE",
              message: ve.message,
              requestId: req.id,
            },
          ],
        });
      }

      const result = await storageService.withActiveProvider(async (provider, storageConfigurationId, configurationRevision) => {
        if (!storageConfigurationId || !configurationRevision || !provider.getCapabilities().directUpload || !provider.createSignedUploadUrl) {
          return { unsupported: provider.name } as const;
        }

        const storageKey = `media/${crypto.randomUUID()}/${inputData.originalFilename.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
        const stagedKey = storageKey.replace(/^media\//, "media/.upload-staging/");
        const signed = await provider.createSignedUploadUrl({
          key: stagedKey,
          contentType: inputData.declaredMime,
          contentLength: inputData.expectedSize,
          expiresInSeconds: 900,
          ifAbsent: true,
        });
        const session = await storageRepoOf(storageService).createUploadSession({
          actorId: req.user!.id,
          publicationId: req.publicationContext?.publicationId || "pub_default",
          storageConfigurationId,
          configurationRevision,
          installationId: storageInstallationId(),
          storageKey: stagedKey,
          originalFilename: inputData.originalFilename,
          declaredMime: inputData.declaredMime,
          expectedSize: inputData.expectedSize,
          assetType: inputData.assetType,
          expiresAt: signed.expiresAt,
        });
        return { payload: {
          uploadSessionId: session.id,
          uploadUrl: signed.uploadUrl,
          storageKey: signed.key,
          headers: signed.headers,
          expiresAt: signed.expiresAt,
        } } as const;
      });
      if (!result.payload) {
        return reply.status(400).send({ errors: [{
          code: "STORAGE_CAPABILITY_NOT_SUPPORTED",
          message: `Active storage provider '${result.unsupported}' does not support direct signed uploads. Use standard API upload.`,
          requestId: req.id,
        }] });
      }
      return reply.status(201).send(result.payload);
    },
  });

  // Direct Upload: Complete / Finalize
  fastify.post("/media/uploads/direct/complete", {
    config: rateLimitConfig(60),
    preHandler: [requireStaffSession, requirePermission("media.upload"), validateOrigin],
    handler: async (req, reply) => {
      const parsed = CompleteDirectUploadInputSchema.safeParse(req.body);
      const result = parsed.success
        ? await finalizeUpload(req, parsed.data.uploadSessionId, false)
        : uploadError(req, 400, "VALIDATION_ERROR", "Invalid upload session ID");
      return reply.status(result.code).send(result.payload);
    },
  });

  // Multipart Upload: Initiate
  fastify.post("/media/uploads/multipart/initiate", {
    config: rateLimitConfig(30),
    preHandler: [
      requireStaffSession,
      requirePermission("media.upload"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const parseResult = InitiateMultipartUploadInputSchema.safeParse(
        req.body,
      );
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: parseResult.error.issues[0]?.message || "Invalid input",
              requestId: req.id,
            },
          ],
        });
      }

      const inputData = parseResult.data;
      if (inputData.expectedSize > maxBytesForAssetType(inputData.assetType)) {
        return reply.status(400).send({ errors: [{
          code: "MEDIA_TOO_LARGE", message: "Declared upload exceeds the asset size limit", requestId: req.id,
        }] });
      }
      try {
        validateMediaMetadata(inputData.originalFilename, inputData.declaredMime, inputData.expectedSize);
      } catch (error) {
        const invalid = asCodedError(error);
        return reply.status(400).send(uploadError(req, 400, invalid.code ?? "MEDIA_INVALID_FILE", invalid.message).payload);
      }
      const result = await storageService.withActiveProvider(async (provider, storageConfigurationId, configurationRevision) => {
        if (!storageConfigurationId || !configurationRevision || !provider.getCapabilities().multipartUpload || !provider.createMultipartUpload) {
          return { unsupported: provider.name } as const;
        }

        const sessionId = crypto.randomUUID();
        const storageKey = `media/.upload-staging/${sessionId}/${inputData.originalFilename.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
        const { uploadId } = await provider.createMultipartUpload({
          key: storageKey,
          contentType: inputData.declaredMime,
          metadata: { "vibress-upload-id": sessionId },
        });
        try {
          const session = await storageRepoOf(storageService).createUploadSession({
            id: sessionId,
            actorId: req.user!.id,
            publicationId: req.publicationContext?.publicationId || "pub_default",
            storageConfigurationId,
            configurationRevision,
            installationId: storageInstallationId(),
            storageKey,
            originalFilename: inputData.originalFilename,
            declaredMime: inputData.declaredMime,
            expectedSize: inputData.expectedSize,
            assetType: inputData.assetType,
            expiresAt: new Date(Date.now() + 86400 * 1000),
            multipartUploadId: uploadId,
          });
          return { payload: { uploadSessionId: session.id, uploadId, storageKey, partSize: MULTIPART_PART_BYTES } } as const;
        } catch (error) {
          await provider.abortMultipartUpload?.({ key: storageKey, uploadId }).catch(() => {});
          throw error;
        }
      });
      if (!result.payload) {
        return reply.status(400).send({ errors: [{
          code: "STORAGE_CAPABILITY_NOT_SUPPORTED",
          message: `Active storage provider '${result.unsupported}' does not support multipart upload.`,
          requestId: req.id,
        }] });
      }
      return reply.status(201).send(result.payload);
    },
  });

  // Multipart Upload: Sign Part URL
  // A single 500 MB asset can legitimately need ~100 part URLs with 5 MB parts.
  fastify.post("/media/uploads/multipart/part-url", {
    config: rateLimitConfig(300),
    preHandler: [
      requireStaffSession,
      requirePermission("media.upload"),
      validateOrigin,
    ],
    handler: transactionalUpload(async (req, reply) => {
      const parseResult = SignMultipartPartInputSchema.safeParse(req.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: parseResult.error.issues[0]?.message || "Invalid input",
              requestId: req.id,
            },
          ],
        });
      }

      const { uploadSessionId, partNumber } = parseResult.data;
      if (partNumber > 10_000) {
        return reply.status(400).send({ errors: [{ code: "VALIDATION_ERROR", message: "Invalid part number", requestId: req.id }] });
      }
      const repo = storageRepoOf(storageService);
      await getDb().execute(sql`SET LOCAL lock_timeout = '5s'`);
      const session = await repo.findUploadSessionById(uploadSessionId, true);

      if (!session || !session.multipartUploadId) {
        return reply.status(404).send({
          errors: [
            {
              code: "STORAGE_MULTIPART_INVALID",
              message: "Multipart upload session not found",
              requestId: req.id,
            },
          ],
        });
      }
      if (session.actorId !== req.user!.id) {
        return reply.status(403).send({
          errors: [
            {
              code: "FORBIDDEN",
              message: "Session belongs to another user",
              requestId: req.id,
            },
          ],
        });
      }

      if (session.publicationId !== (req.publicationContext?.publicationId || "pub_default")) {
        return reply.status(409).send({ errors: [{
          code: "STORAGE_UPLOAD_DESTINATION_UNAVAILABLE",
          message: "This upload has no verifiable storage destination. Start a new upload.",
          requestId: req.id,
        }] });
      }
      if (session.state !== "pending" || session.multipartParts || session.expiresAt.getTime() - Date.now() < 1000) {
        return reply.status(400).send({ errors: [{
          code: "STORAGE_UPLOAD_INVALID",
          message: "Upload session is no longer accepting parts",
          requestId: req.id,
        }] });
      }
      if (partNumber > Math.ceil(session.expectedSize / MULTIPART_PART_BYTES)) {
        return reply.status(400).send(uploadError(req, 400, "STORAGE_MULTIPART_INVALID", "Part exceeds the reserved upload size").payload);
      }

      const activeProvider = await storageService.resolveSessionProvider(session, req.publicationContext?.publicationId || "pub_default");
      if (!activeProvider) {
        return reply.status(409).send({ errors: [{
          code: "STORAGE_UPLOAD_DESTINATION_UNAVAILABLE",
          message: "This upload has no verifiable storage destination. Start a new upload.",
          requestId: req.id,
        }] });
      }
      if (typeof activeProvider.getSignedPartUrl !== "function") {
        return reply.status(400).send({
          errors: [
            {
              code: "STORAGE_CAPABILITY_NOT_SUPPORTED",
              message: "Provider missing getSignedPartUrl",
              requestId: req.id,
            },
          ],
        });
      }

      const partResult = await activeProvider.getSignedPartUrl({
        key: session.storageKey,
        uploadId: session.multipartUploadId,
        partNumber,
        contentLength: Math.min(MULTIPART_PART_BYTES, session.expectedSize - (partNumber - 1) * MULTIPART_PART_BYTES),
        expiresInSeconds: Math.min(900, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000)),
      });

      return reply.status(200).send(partResult);
    }),
  });

  // Multipart Upload: Complete
  fastify.post("/media/uploads/multipart/complete", {
    config: rateLimitConfig(30),
    preHandler: [requireStaffSession, requirePermission("media.upload"), validateOrigin],
    handler: async (req, reply) => {
      const parsed = CompleteMultipartUploadInputSchema.safeParse(req.body);
      const result = parsed.success
        ? await finalizeUpload(req, parsed.data.uploadSessionId, true, parsed.data.parts)
        : uploadError(req, 400, "VALIDATION_ERROR", "Invalid multipart completion");
      return reply.status(result.code).send(result.payload);
    },
  });

  // Multipart Upload: Abort
  fastify.post("/media/uploads/multipart/abort", {
    config: rateLimitConfig(60),
    preHandler: [
      requireStaffSession,
      requirePermission("media.upload"),
      validateOrigin,
    ],
    handler: transactionalUpload(async (req, reply) => {
      const parsed = CompleteDirectUploadInputSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ errors: [{
          code: "VALIDATION_ERROR", message: "Invalid upload session ID", requestId: req.id,
        }] });
      }
      const { uploadSessionId } = parsed.data;
      const repo = storageRepoOf(storageService);
      const session = await repo.findUploadSessionById(uploadSessionId, true);

      if (!session || !session.multipartUploadId) {
        return reply.status(404).send({
          errors: [
            {
              code: "STORAGE_MULTIPART_INVALID",
              message: "Multipart upload session not found",
              requestId: req.id,
            },
          ],
        });
      }

      if (session.actorId !== req.user!.id) {
        return reply.status(403).send({
          errors: [
            {
              code: "FORBIDDEN",
              message: "Upload session belongs to another user",
              requestId: req.id,
            },
          ],
        });
      }

      if (session.publicationId !== (req.publicationContext?.publicationId || "pub_default")) {
        return reply.status(409).send({ errors: [{
          code: "STORAGE_UPLOAD_DESTINATION_UNAVAILABLE",
          message: "This upload has no verifiable storage destination. Start a new upload.",
          requestId: req.id,
        }] });
      }
      if (session.state !== "pending" || session.multipartParts || session.expiresAt.getTime() < Date.now()) {
        return reply.status(400).send({ errors: [{
          code: "STORAGE_UPLOAD_INVALID",
          message: "Upload session is no longer pending",
          requestId: req.id,
        }] });
      }

      const activeProvider = await storageService.resolveSessionProvider(session, req.publicationContext?.publicationId || "pub_default");
      if (!activeProvider) {
        return reply.status(409).send({ errors: [{
          code: "STORAGE_UPLOAD_DESTINATION_UNAVAILABLE",
          message: "This upload has no verifiable storage destination. Start a new upload.",
          requestId: req.id,
        }] });
      }
      if (!activeProvider.abortMultipartUpload) {
        return reply.status(400).send({ errors: [{
          code: "STORAGE_CAPABILITY_NOT_SUPPORTED",
          message: "Storage provider cannot abort this upload",
          requestId: req.id,
        }] });
      }
      await activeProvider.abortMultipartUpload({
        key: session.storageKey,
        uploadId: session.multipartUploadId,
      });
      await repo.updateUploadSessionState(uploadSessionId, "failed");

      return reply.status(200).send({ success: true });
    }),
  });
}
