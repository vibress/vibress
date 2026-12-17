import { FastifyInstance } from "fastify";
import {
  ListMediaFilterSchema,
  UpdateMediaInputSchema,
} from "@vibress/api-contracts";
import { mediaService } from "../services";
import {
  requireStaffSession,
  requirePermission,
  validateOrigin,
} from "../middleware/auth";
import {
  MediaError,
  MediaInUseError,
  MediaInvalidFileError,
  MediaMimeMismatchError,
  MediaNotFoundError,
  MediaStorageError,
  MediaTooLargeError,
  MediaTypeNotAllowedError,
  MediaUploadFailedError,
} from "@vibress/media";
import { errorMessage } from "../helpers/errors";
import { MEDIA_UPLOAD_BODY_LIMIT_BYTES } from "../constants/limits";
import { rateLimitConfig } from "../constants/rate-limits";

export async function mediaRoutes(fastify: FastifyInstance) {
  // Upload media asset
  fastify.post("/media", {
    bodyLimit: MEDIA_UPLOAD_BODY_LIMIT_BYTES,
    config: rateLimitConfig(30),
    preHandler: [
      requireStaffSession,
      requirePermission("media.upload"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const contentLength = req.headers["content-length"];
      if (
        contentLength &&
        parseInt(contentLength, 10) > MEDIA_UPLOAD_BODY_LIMIT_BYTES
      ) {
        return reply.status(413).send({
          errors: [
            {
              code: "PAYLOAD_TOO_LARGE",
              message: "Request body is too large",
              requestId: req.id,
            },
          ],
        });
      }

      let fileData;
      try {
        fileData = await req.file();
      } catch (err) {
        const isTooLarge =
          (err as any)?.statusCode === 413 ||
          (err as any)?.code === "FST_REQ_FILE_TOO_LARGE" ||
          (err as any)?.code === "FST_ERR_CTP_BODY_TOO_LARGE";
        const statusCode = isTooLarge ? 413 : 400;
        return reply.status(statusCode).send({
          errors: [
            {
              code: isTooLarge ? "PAYLOAD_TOO_LARGE" : "MEDIA_UPLOAD_FAILED",
              message:
                errorMessage(err) ||
                (isTooLarge
                  ? "Uploaded file exceeds maximum allowed size"
                  : "Failed to parse multipart upload"),
              requestId: req.id,
            },
          ],
        });
      }

      if (!fileData) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "No file uploaded in multipart request",
              requestId: req.id,
            },
          ],
        });
      }

      let buffer: Buffer;
      try {
        buffer = await fileData.toBuffer();
      } catch (err) {
        const isTooLarge =
          (err as any)?.statusCode === 413 ||
          (err as any)?.code === "FST_REQ_FILE_TOO_LARGE" ||
          (err as any)?.code === "FST_ERR_CTP_BODY_TOO_LARGE";
        const statusCode = isTooLarge ? 413 : 400;
        return reply.status(statusCode).send({
          errors: [
            {
              code: isTooLarge ? "PAYLOAD_TOO_LARGE" : "MEDIA_UPLOAD_FAILED",
              message: isTooLarge
                ? "Uploaded file exceeds maximum allowed size"
                : `Failed to read file buffer: ${errorMessage(err)}`,
              requestId: req.id,
            },
          ],
        });
      }

      if (fileData.file.truncated) {
        return reply.status(413).send({
          errors: [
            {
              code: "PAYLOAD_TOO_LARGE",
              message: "Uploaded file exceeds maximum allowed size",
              requestId: req.id,
            },
          ],
        });
      }

      const filename = fileData.filename || "unnamed-file";
      const mimeType = fileData.mimetype || "application/octet-stream";
      const idempotencyKey = req.headers["x-idempotency-key"];
      if (Array.isArray(idempotencyKey)) {
        return reply.status(400).send({ errors: [{
          code: "MEDIA_IDEMPOTENCY_KEY_INVALID", message: "Invalid media idempotency key", requestId: req.id,
        }] });
      }

      try {
        const asset = await mediaService.uploadMedia(
          {
            filename,
            mimeType,
            buffer,
            idempotencyKey,
            publicationId: req.publicationContext?.publicationId,
          },
          req.user!.id,
        );

        const url = await mediaService.getMediaUrl(asset);

        return reply.status(201).send({
          media: {
            ...asset,
            url,
          },
        });
      } catch (err) {
        if (err instanceof MediaError && err.code === "MEDIA_IDEMPOTENCY_CONFLICT") {
          return reply.status(409).send({ errors: [{ code: err.code, message: err.message, requestId: req.id }] });
        }
        if (err instanceof MediaError && err.code === "MEDIA_IDEMPOTENCY_KEY_INVALID") {
          return reply.status(400).send({ errors: [{ code: err.code, message: err.message, requestId: req.id }] });
        }
        if (err instanceof MediaTooLargeError) {
          return reply.status(413).send({
            errors: [
              { code: err.code, message: err.message, requestId: req.id },
            ],
          });
        }
        if (
          err instanceof MediaTypeNotAllowedError ||
          err instanceof MediaMimeMismatchError ||
          err instanceof MediaInvalidFileError
        ) {
          return reply.status(422).send({
            errors: [
              { code: err.code, message: err.message, requestId: req.id },
            ],
          });
        }
        if (err instanceof MediaStorageError) {
          return reply.status(500).send({
            errors: [
              { code: err.code, message: err.message, requestId: req.id },
            ],
          });
        }
        if (err instanceof MediaUploadFailedError) {
          return reply.status(400).send({
            errors: [
              { code: err.code, message: err.message, requestId: req.id },
            ],
          });
        }
        if (err instanceof MediaError) {
          return reply.status(400).send({
            errors: [
              { code: err.code, message: err.message, requestId: req.id },
            ],
          });
        }
        return reply.status(500).send({
          errors: [
            {
              code: "MEDIA_UPLOAD_FAILED",
              message: errorMessage(err) || "Media upload failed",
              requestId: req.id,
            },
          ],
        });
      }
    },
  });

  // List media assets
  fastify.get("/media", {
    preHandler: [requireStaffSession, requirePermission("media.read")],
    handler: async (req, reply) => {
      const parseResult = ListMediaFilterSchema.safeParse(req.query);
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message:
                parseResult.error.issues[0]?.message || "Invalid query filters",
              requestId: req.id,
            },
          ],
        });
      }

      const result = await mediaService.listMedia({
        ...parseResult.data,
        publicationId: req.publicationContext?.publicationId,
      });
      const itemsWithUrls = await Promise.all(
        result.items.map(async (item) => {
          const url = await mediaService.getMediaUrl(item);
          return { ...item, url };
        }),
      );

      return reply.status(200).send({
        items: itemsWithUrls,
        total: result.total,
      });
    },
  });

  // Get media asset by ID
  fastify.get("/media/:id", {
    preHandler: [requireStaffSession, requirePermission("media.read")],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const asset = await mediaService.getMediaById(
          id,
          req.publicationContext?.publicationId,
        );
        const url = await mediaService.getMediaUrl(asset);

        return reply.status(200).send({
          media: { ...asset, url },
        });
      } catch (err) {
        if (err instanceof MediaNotFoundError) {
          return reply.status(404).send({
            errors: [
              {
                code: "MEDIA_NOT_FOUND",
                message: err.message,
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Update media asset metadata
  fastify.patch("/media/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("media.edit"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const parseResult = UpdateMediaInputSchema.safeParse(req.body);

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

      try {
        const updated = await mediaService.updateMediaMetadata(
          id,
          parseResult.data,
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        const url = await mediaService.getMediaUrl(updated);

        return reply.status(200).send({
          media: { ...updated, url },
        });
      } catch (err) {
        if (err instanceof MediaNotFoundError) {
          return reply.status(404).send({
            errors: [
              {
                code: "MEDIA_NOT_FOUND",
                message: err.message,
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Delete media asset
  fastify.delete("/media/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("media.delete"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        await mediaService.deleteMedia(
          id,
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        return reply.status(200).send({ success: true });
      } catch (err) {
        if (err instanceof MediaInUseError) {
          const inUse = err as MediaInUseError & { referenceCount?: number };
          return reply.status(409).send({
            errors: [
              {
                code: "MEDIA_IN_USE",
                message: err.message,
                referenceCount: inUse.referenceCount,
                requestId: req.id,
              },
            ],
          });
        }
        if (err instanceof MediaNotFoundError) {
          return reply.status(404).send({
            errors: [
              {
                code: "MEDIA_NOT_FOUND",
                message: err.message,
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Get media references
  fastify.get("/media/:id/references", {
    preHandler: [requireStaffSession, requirePermission("media.read")],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const summary = await mediaService.getMediaReferences(
          id,
          req.publicationContext?.publicationId,
        );
        return reply.status(200).send({ summary });
      } catch (err) {
        if (err instanceof MediaNotFoundError) {
          return reply.status(404).send({
            errors: [
              {
                code: "MEDIA_NOT_FOUND",
                message: err.message,
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });
}
