import { FastifyInstance, FastifyRequest } from "fastify";
import {
  CreatePostInputSchema,
  UpdatePostInputSchema,
  SchedulePostInputSchema,
  PatchPostFeatureImageInputSchema,
} from "@vibress/api-contracts";
import {
  postsService,
  authorsService,
  revisionsService,
  mediaService,
  editorialCollaborationService,
} from "../services";
import {
  requireStaffSession,
  requirePermission,
  validateOrigin,
} from "../middleware/auth";
import { hasResourcePermission } from "@vibress/security";
import { PostDomainError, ListPostsFilter } from "@vibress/posts";
import {
  crdtPersistence,
  CrdtPersistenceError,
  createRestoredYjsSeedSnapshot,
} from "../collaboration/crdt-persistence";
import { roomManager } from "../collaboration/room-manager";
import { DOCUMENT_CONTENT_BODY_LIMIT_BYTES } from "../constants/limits";
import { parsePaginationParam } from "../helpers/pagination";

async function verifyPostEditAccess(id: string, req: FastifyRequest) {
  const existingPost = await postsService.findById(
    id,
    req.publicationContext?.publicationId,
  );
  if (!existingPost) {
    throw new PostDomainError("POST_NOT_FOUND", "Post not found");
  }
  const postAuthors = await authorsService.getPostAuthors(existingPost.id);
  const postAuthorIds = (postAuthors || [])
    .map((a: { id?: string; authorId?: string }) => a?.id || a?.authorId)
    .filter((v): v is string => Boolean(v));
  const isAuthorized = hasResourcePermission("posts.edit", {
    actorId: req.user!.id,
    resourceOwnerId: existingPost.primaryAuthorId,
    resourceAuthorIds: postAuthorIds,
    userRoles: req.roles,
    userPermissions: req.permissions,
    publicationId: req.publicationContext?.publicationId,
    resourcePublicationId: existingPost.publicationId,
  });
  if (!isAuthorized) {
    throw new PostDomainError(
      "FORBIDDEN",
      "Forbidden: You do not have permission to modify another author's post",
    );
  }
  return existingPost;
}

async function resolvePostFeatureImage(
  featureImageId: string | null,
  publicationId?: string,
) {
  if (!featureImageId) return null;
  try {
    const asset = await mediaService.getMediaById(featureImageId, publicationId);
    const unsplashHotlinkUrl = (asset.metadata as any)?.unsplash?.urls?.regular;
    const url = unsplashHotlinkUrl || (await mediaService.getMediaUrl(asset));
    return {
      id: asset.id,
      url,
      storageProvider: asset.storageProvider,
      storageKey: asset.storageKey,
      originalFilename: asset.originalFilename,
      displayName: asset.displayName,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      width: asset.width,
      height: asset.height,
      metadata: asset.metadata,
    };
  } catch {
    return null;
  }
}

export async function postRoutes(fastify: FastifyInstance) {
  // List posts
  fastify.get("/posts", {
    preHandler: [requireStaffSession, requirePermission("posts.read")],
    handler: async (req, reply) => {
      const { status, authorId, search, limit, offset, sortBy, sortOrder } =
        (req.query ?? {}) as {
          status?: string;
          authorId?: string;
          search?: string;
          limit?: string;
          offset?: string;
          sortBy?: string;
          sortOrder?: string;
        };
      const params: ListPostsFilter = {
        publicationId: req.publicationContext?.publicationId,
      };
      if (status) params.status = status as ListPostsFilter["status"];
      if (authorId) params.authorId = authorId;
      if (search) params.search = search;
      if (limit !== undefined) {
        params.limit = parsePaginationParam(limit, 50, 1, 100);
      }
      if (offset !== undefined) {
        params.offset = parsePaginationParam(offset, 0, 0);
      }
      if (sortBy) params.sortBy = sortBy as ListPostsFilter["sortBy"];
      if (sortOrder)
        params.sortOrder = sortOrder as ListPostsFilter["sortOrder"];
      const result = await postsService.listPosts(params);

      const postsWithDetails = await Promise.all(
        result.posts.map(async (p) => {
          const authors = await authorsService.getPostAuthors(p.id);
          const tagIds = await postsService.getPostTagIds(p.id);
          // Additive list-view thumbnail, resolved within the authoritative publication.
          const featureImage = await resolvePostFeatureImage(
            p.featureImageId,
            req.publicationContext?.publicationId,
          );
          return { ...p, authors, tagIds, featureImage: featureImage ? { url: featureImage.url } : null };
        }),
      );

      return reply.status(200).send({
        posts: postsWithDetails,
        total: result.total,
      });
    },
  });

  // Get post by ID
  fastify.get("/posts/:id", {
    preHandler: [requireStaffSession, requirePermission("posts.read")],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const post = await postsService.findById(
        id,
        req.publicationContext?.publicationId,
      );
      if (!post) {
        return reply.status(404).send({
          errors: [
            {
              code: "POST_NOT_FOUND",
              message: "Post not found",
              requestId: req.id,
            },
          ],
        });
      }

      const authors = await authorsService.getPostAuthors(id);
      const tagIds = await postsService.getPostTagIds(id);
      const featureImage = await resolvePostFeatureImage(
        post.featureImageId,
        req.publicationContext?.publicationId,
      );

      return reply.status(200).send({
        post: { ...post, authors, tagIds, featureImage },
      });
    },
  });

  // Create post
  fastify.post("/posts", {
    bodyLimit: DOCUMENT_CONTENT_BODY_LIMIT_BYTES,
    preHandler: [
      requireStaffSession,
      requirePermission("posts.create"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const parseResult = CreatePostInputSchema.safeParse(req.body);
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
        const post = await postsService.createPost(
          {
            ...parseResult.data,
            publicationId: req.publicationContext?.publicationId,
            scheduledAt: parseResult.data.scheduledAt
              ? new Date(parseResult.data.scheduledAt)
              : null,
          },
          req.user!.id,
          req.publicationContext?.publicationId,
        );

        const authors = await authorsService.getPostAuthors(post.id);
        const tagIds = await postsService.getPostTagIds(post.id);

        return reply.status(201).send({
          post: { ...post, authors, tagIds },
        });
      } catch (err: unknown) {
        if (
          err instanceof PostDomainError &&
          (err.code === "INVALID_AUTHOR_PUBLICATION" ||
            err.code === "INVALID_TAG_PUBLICATION" ||
            err.code === "INVALID_FEATURE_IMAGE")
        ) {
          return reply.status(400).send({
            errors: [
              {
                code: err.code,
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

  // Update post
  fastify.put("/posts/:id", {
    bodyLimit: DOCUMENT_CONTENT_BODY_LIMIT_BYTES,
    preHandler: [
      requireStaffSession,
      requirePermission("posts.edit"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const parseResult = UpdatePostInputSchema.safeParse(req.body);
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

      const incomingChildren = (parseResult.data.content as any)?.root?.children?.length ?? -1;
      console.log(`[FORENSIC] API_RECEIVED postId=${id} expectedVersion=${parseResult.data.expectedVersion} incomingChildren=${incomingChildren}`);

      let resolvedPubId =
        req.publicationContext?.publicationId || "pub_default";
      try {
        const isRecoverDraft =
          (req.query as Record<string, string> | undefined)?.recoverDraft === "1";
        const existingPost = await verifyPostEditAccess(id, req);
        resolvedPubId =
          existingPost.publicationId ||
          req.publicationContext?.publicationId ||
          "pub_default";

        let post;
        if (isRecoverDraft) {
          const coordinated = await roomManager.executeCoordinatedRestore({
            publicationId: resolvedPubId,
            postId: id,
            revisionId: "offline-draft-recovery",
            loadPreRestoreVersion: async () => {
              const latest = await postsService.findById(id, resolvedPubId);
              return latest?.version ?? existingPost.version;
            },
            executeDbRestore: () =>
              postsService.updatePost(id, parseResult.data, {
                userId: req.user!.id,
                roles: req.roles,
                permissions: req.permissions,
                publicationId: req.publicationContext?.publicationId,
              }),
          });
          post = coordinated.post;
          editorialCollaborationService.clearYjsDocUpdates(id, resolvedPubId);
        } else {
          if (
            roomManager.isRestoreLocked(resolvedPubId, id) ||
            crdtPersistence.hasPendingRecovery(resolvedPubId, id)
          ) {
            return reply.status(409).send({
              errors: [
                {
                  code: "CONTENT_CONFLICT",
                  message:
                    "Document revision restoration is currently in progress",
                  requestId: req.id,
                },
              ],
            });
          }
          const activeRestoreState = await crdtPersistence.getRestorationState(
            resolvedPubId,
            id,
          );
          if (
            activeRestoreState?.status === "IN_PROGRESS" ||
            activeRestoreState?.status === "REQUIRES_RECOVERY"
          ) {
            return reply.status(409).send({
              errors: [
                {
                  code: "CONTENT_CONFLICT",
                  message:
                    "Document revision restoration requires reconciliation before saving",
                  requestId: req.id,
                },
              ],
            });
          }

          post = await postsService.updatePost(
            id,
            parseResult.data,
            {
              userId: req.user!.id,
              roles: req.roles,
              permissions: req.permissions,
              publicationId: req.publicationContext?.publicationId,
            },
          );

          // Preserve durable CRDT snapshot & parent structs for active collaborative rooms (P0-1)
          try {
            const activeRoom = roomManager.getRoom(resolvedPubId, id);
            if (activeRoom && activeRoom.isHydrated()) {
              const roomState = activeRoom.getCurrentStateUpdate();
              if (roomState) {
                await crdtPersistence.compact(resolvedPubId, id, roomState);
              }
            } else if (
              (!activeRoom || activeRoom.peerCount === 0) &&
              parseResult.data.content !== undefined
            ) {
              const [currentEpoch, existingUpdates, existingRevoked] =
                await Promise.all([
                  crdtPersistence.getEpoch(resolvedPubId, id),
                  crdtPersistence.getUpdates(resolvedPubId, id),
                  crdtPersistence.getRevokedClientIds(resolvedPubId, id),
                ]);
              if (currentEpoch >= 2 || existingUpdates.length > 0) {
                const currentGen = await crdtPersistence.getOrInitGenerationId(
                  resolvedPubId,
                  id,
                  currentEpoch,
                );
                const refreshedSnapshot = createRestoredYjsSeedSnapshot({
                  epoch: currentEpoch,
                  generationId: currentGen,
                  canonicalDocument: post.content,
                  restoredPostVersion: post.version,
                  avoidClientIds: existingRevoked,
                });
                await crdtPersistence.compact(
                  resolvedPubId,
                  id,
                  refreshedSnapshot,
                );
              }
              editorialCollaborationService.clearYjsDocUpdates(
                id,
                resolvedPubId,
              );
            }
          } catch {
            // Non-blocking compaction after PostgreSQL commit on routine autosave
          }
        }
        const persistedChildren = (post.content as any)?.root?.children?.length ?? -1;
        console.log(`[FORENSIC] DB_PERSISTED postId=${id} newVersion=${post.version} persistedChildren=${persistedChildren}`);

        const authors = await authorsService.getPostAuthors(post.id);
        const tagIds = await postsService.getPostTagIds(post.id);
        const featureImage = await resolvePostFeatureImage(
          post.featureImageId,
          req.publicationContext?.publicationId,
        );

        return reply.status(200).send({
          post: { ...post, authors, tagIds, featureImage },
        });
      } catch (err: unknown) {
        if (err instanceof CrdtPersistenceError) {
          const requiresRecovery = crdtPersistence.hasPendingRecovery(
            resolvedPubId,
            id,
          );
          return reply.status(503).send({
            errors: [
              {
                code: err.code,
                message: err.message,
                restorationStatus: requiresRecovery
                  ? "REQUIRES_RECOVERY"
                  : "FAILED",
                requestId: req.id,
              },
            ],
          });
        }

        if (err instanceof PostDomainError) {
          if (err.code === "FORBIDDEN") {
            return reply.status(403).send({
              errors: [
                {
                  code: "FORBIDDEN",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (
            err.code === "INVALID_AUTHOR_PUBLICATION" ||
            err.code === "INVALID_TAG_PUBLICATION" ||
            err.code === "INVALID_FEATURE_IMAGE"
          ) {
            return reply.status(400).send({
              errors: [
                {
                  code: err.code,
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "CONTENT_CONFLICT") {
            return reply.status(409).send({
              errors: [
                {
                  code: "CONTENT_CONFLICT",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "POST_NOT_FOUND") {
            return reply.status(404).send({
              errors: [
                {
                  code: "POST_NOT_FOUND",
                  message: "Post not found",
                  requestId: req.id,
                },
              ],
            });
          }
        }
        throw err;
      }
    },
  });

  // Patch feature image (metadata only — does NOT touch content, Yjs, CRDT, or increment content version)
  fastify.patch("/posts/:id/feature-image", {
    preHandler: [
      requireStaffSession,
      requirePermission("posts.edit"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const parseResult = PatchPostFeatureImageInputSchema.safeParse(req.body);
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
        const post = await postsService.patchFeatureImage(
          id,
          {
            featureImageId: parseResult.data.featureImageId ?? null,
            ...(parseResult.data.featureImageAlt !== undefined
              ? { featureImageAlt: parseResult.data.featureImageAlt }
              : {}),
            ...(parseResult.data.featureImageCaption !== undefined
              ? { featureImageCaption: parseResult.data.featureImageCaption }
              : {}),
          },
          {
            userId: req.user!.id,
            roles: req.roles,
            permissions: req.permissions,
            publicationId: req.publicationContext?.publicationId,
          },
        );

        const authors = await authorsService.getPostAuthors(post.id);
        const tagIds = await postsService.getPostTagIds(post.id);
        const featureImage = await resolvePostFeatureImage(
          post.featureImageId,
          req.publicationContext?.publicationId,
        );

        return reply.status(200).send({
          post: { ...post, authors, tagIds, featureImage },
        });
      } catch (err: unknown) {
        if (err instanceof PostDomainError) {
          if (err.code === "FORBIDDEN") {
            return reply.status(403).send({
              errors: [
                {
                  code: "FORBIDDEN",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "INVALID_FEATURE_IMAGE") {
            return reply.status(400).send({
              errors: [
                {
                  code: "INVALID_FEATURE_IMAGE",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "POST_NOT_FOUND") {
            return reply.status(404).send({
              errors: [
                {
                  code: "POST_NOT_FOUND",
                  message: "Post not found",
                  requestId: req.id,
                },
              ],
            });
          }
        }
        throw err;
      }
    },
  });

  // Delete post
  fastify.delete("/posts/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("posts.delete"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        await postsService.deletePost(id, {
          userId: req.user!.id,
          roles: req.roles,
          permissions: req.permissions,
          publicationId: req.publicationContext?.publicationId,
        });
        return reply.status(200).send({ success: true });
      } catch (err: unknown) {
        if (err instanceof PostDomainError) {
          if (err.code === "FORBIDDEN") {
            return reply.status(403).send({
              errors: [
                {
                  code: "FORBIDDEN",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "POST_NOT_FOUND") {
            return reply.status(404).send({
              errors: [
                {
                  code: "POST_NOT_FOUND",
                  message: "Post not found",
                  requestId: req.id,
                },
              ],
            });
          }
        }
        throw err;
      }
    },
  });

  // Publish post
  fastify.post("/posts/:id/publish", {
    preHandler: [
      requireStaffSession,
      requirePermission("posts.publish"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const post = await postsService.publishPost(
          id,
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        return reply.status(200).send({ post });
      } catch (err: unknown) {
        if (err instanceof PostDomainError) {
          if (err.code === "POST_NOT_FOUND") {
            return reply.status(404).send({
              errors: [
                {
                  code: "POST_NOT_FOUND",
                  message: "Post not found",
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "VALIDATION_ERROR") {
            return reply.status(400).send({
              errors: [
                {
                  code: "VALIDATION_ERROR",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
        }
        throw err;
      }
    },
  });

  // Unpublish post
  fastify.post("/posts/:id/unpublish", {
    preHandler: [
      requireStaffSession,
      requirePermission("posts.publish"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const post = await postsService.unpublishPost(
          id,
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        return reply.status(200).send({ post });
      } catch (err: unknown) {
        if (err instanceof PostDomainError && err.code === "POST_NOT_FOUND") {
          return reply.status(404).send({
            errors: [
              {
                code: "POST_NOT_FOUND",
                message: "Post not found",
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Schedule post
  fastify.post("/posts/:id/schedule", {
    preHandler: [
      requireStaffSession,
      requirePermission("posts.publish"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const parseResult = SchedulePostInputSchema.safeParse(req.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message:
                parseResult.error.issues[0]?.message ||
                "Invalid schedule timestamp",
              requestId: req.id,
            },
          ],
        });
      }

      try {
        const scheduledAt = new Date(parseResult.data.scheduledAt);
        const post = await postsService.schedulePost(
          id,
          scheduledAt,
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        return reply.status(200).send({ post });
      } catch (err: unknown) {
        if (err instanceof PostDomainError) {
          if (err.code === "INVALID_SCHEDULE_TIME") {
            return reply.status(400).send({
              errors: [
                {
                  code: "INVALID_SCHEDULE_TIME",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "POST_NOT_FOUND") {
            return reply.status(404).send({
              errors: [
                {
                  code: "POST_NOT_FOUND",
                  message: "Post not found",
                  requestId: req.id,
                },
              ],
            });
          }
        }
        throw err;
      }
    },
  });

  // Cancel post schedule
  fastify.post("/posts/:id/cancel-schedule", {
    preHandler: [
      requireStaffSession,
      requirePermission("posts.publish"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const post = await postsService.cancelSchedule(
          id,
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        return reply.status(200).send({ post });
      } catch (err: unknown) {
        if (err instanceof PostDomainError && err.code === "POST_NOT_FOUND") {
          return reply.status(404).send({
            errors: [
              {
                code: "POST_NOT_FOUND",
                message: "Post not found",
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Get post revisions
  fastify.get("/posts/:id/revisions", {
    preHandler: [requireStaffSession, requirePermission("posts.read")],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const post = await postsService.findById(
        id,
        req.publicationContext?.publicationId,
      );
      if (!post) {
        return reply.status(404).send({
          errors: [
            {
              code: "POST_NOT_FOUND",
              message: "Post not found",
              requestId: req.id,
            },
          ],
        });
      }

      const revisions = await revisionsService.getRevisions("post", id);
      return reply.status(200).send({ revisions });
    },
  });

  // Restore post revision
  fastify.post("/posts/:id/revisions/:revisionId/restore", {
    preHandler: [
      requireStaffSession,
      requirePermission("posts.edit"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id, revisionId } = req.params as {
        id: string;
        revisionId: string;
      };
      let resolvedPubId = req.publicationContext?.publicationId || "pub_default";
      try {
        const existingPost = await verifyPostEditAccess(id, req);
        resolvedPubId =
          existingPost.publicationId ||
          req.publicationContext?.publicationId ||
          "pub_default";

        const { post, epoch, generationId } =
          await roomManager.executeCoordinatedRestore({
            publicationId: resolvedPubId,
            postId: id,
            revisionId,
            loadPreRestoreVersion: async () => {
              const latest = await postsService.findById(id, resolvedPubId);
              return latest?.version ?? existingPost.version;
            },
            executeDbRestore: () =>
              postsService.restoreRevision(id, revisionId, {
                userId: req.user!.id,
                roles: req.roles,
                permissions: req.permissions,
                publicationId: req.publicationContext?.publicationId,
              }),
          });

        editorialCollaborationService.clearYjsDocUpdates(id, resolvedPubId);

        return reply.status(200).send({
          post,
          epoch,
          generationId,
          restorationStatus: "COMMITTED",
        });
      } catch (err: unknown) {
        if (err instanceof CrdtPersistenceError) {
          const requiresRecovery = crdtPersistence.hasPendingRecovery(
            resolvedPubId,
            id,
          );
          return reply.status(503).send({
            errors: [
              {
                code: err.code,
                message: err.message,
                restorationStatus: requiresRecovery
                  ? "REQUIRES_RECOVERY"
                  : "FAILED",
                requestId: req.id,
              },
            ],
          });
        }
        if (err instanceof PostDomainError) {
          if (err.code === "FORBIDDEN") {
            return reply.status(403).send({
              errors: [
                {
                  code: "FORBIDDEN",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "POST_NOT_FOUND") {
            return reply.status(404).send({
              errors: [
                {
                  code: "POST_NOT_FOUND",
                  message: "Post not found",
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "REVISION_NOT_FOUND") {
            return reply.status(404).send({
              errors: [
                {
                  code: "REVISION_NOT_FOUND",
                  message: "Revision not found",
                  requestId: req.id,
                },
              ],
            });
          }
          if (err.code === "CONTENT_CONFLICT") {
            return reply.status(409).send({
              errors: [
                {
                  code: "CONTENT_CONFLICT",
                  message: err.message,
                  requestId: req.id,
                },
              ],
            });
          }
        }
        throw err;
      }
    },
  });
}
