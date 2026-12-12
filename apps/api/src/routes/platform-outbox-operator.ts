import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defaultOutboxRepository, type OutboxQuarantineScope } from "@vibress/events";
import {
  requirePermission,
  requireStaffSession,
  validateOrigin,
} from "../middleware/auth";
import { auditService } from "../services";

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  applicationId: z.string().trim().min(1).max(128).optional(),
  installationId: z.string().trim().min(1).max(128).optional(),
});

const ReplayBodySchema = z.object({
  reason: z.string().trim().min(3).max(500),
  applicationId: z.string().trim().min(1).max(128).optional(),
  installationId: z.string().trim().min(1).max(128).optional(),
});

function buildOutboxScope(
  publicationId: string,
  applicationId?: string,
  installationId?: string,
): OutboxQuarantineScope {
  return {
    publicationId,
    ...(applicationId ? { applicationId } : {}),
    ...(installationId ? { installationId } : {}),
  };
}

/**
 * Operator recovery routes for quarantined/poisoned outbox events (M06-E09).
 */
export async function adminOutboxOperatorRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get("/system/outbox/quarantined", {
    preHandler: [requireStaffSession, requirePermission("system.read")],
    handler: async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const publicationId = req.publicationContext?.publicationId?.trim();
      if (!publicationId) {
        return reply.code(403).send({
          errors: [
            {
              code: "PUBLICATION_CONTEXT_REQUIRED",
              message: "Authoritative publication context is required",
              requestId: req.id,
            },
          ],
        });
      }
      const query = ListQuerySchema.safeParse(req.query);
      if (!query.success) {
        return reply.code(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "Invalid quarantine list query",
              requestId: req.id,
            },
          ],
        });
      }
      const scope = buildOutboxScope(
        publicationId,
        query.data.applicationId,
        query.data.installationId,
      );
      const events = await defaultOutboxRepository.listQuarantined({
        ...(query.data.limit !== undefined ? { limit: query.data.limit } : {}),
        scope,
      });
      return reply.status(200).send({ events });
    },
  });

  fastify.post("/system/outbox/quarantined/:id/replay", {
    preHandler: [
      requireStaffSession,
      requirePermission("system.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const publicationId = req.publicationContext?.publicationId?.trim();
      if (!publicationId) {
        return reply.code(403).send({
          errors: [
            {
              code: "PUBLICATION_CONTEXT_REQUIRED",
              message: "Authoritative publication context is required",
              requestId: req.id,
            },
          ],
        });
      }
      const params = req.params as { id?: string };
      const body = ReplayBodySchema.safeParse(req.body);
      if (!params.id?.trim() || !body.success) {
        return reply.code(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "Valid outbox event id and replay reason (min 3 chars) are required",
              requestId: req.id,
            },
          ],
        });
      }
      const actor = req.user?.id?.trim();
      if (!actor) {
        return reply.code(401).send({
          errors: [
            {
              code: "UNAUTHORIZED",
              message: "Authenticated staff actor is required",
              requestId: req.id,
            },
          ],
        });
      }
      const scope = buildOutboxScope(
        publicationId,
        body.data.applicationId,
        body.data.installationId,
      );
      const requeued = await defaultOutboxRepository.requeueQuarantined(
        params.id,
        { actor, reason: body.data.reason, scope },
      );
      if (!requeued) {
        return reply.code(404).send({
          errors: [
            {
              code: "OUTBOX_EVENT_NOT_QUARANTINED",
              message: "Quarantined outbox event not found in authoritative scope",
              requestId: req.id,
            },
          ],
        });
      }
      await auditService.record({
        actorUserId: actor,
        action: "outbox.quarantined.replayed",
        targetType: "outbox_event",
        targetId: requeued.id,
        metadata: {
          publicationId,
          eventType: requeued.eventType,
          attempts: requeued.attempts,
          reason: body.data.reason,
          ...(body.data.applicationId ? { applicationId: body.data.applicationId } : {}),
          ...(body.data.installationId ? { installationId: body.data.installationId } : {}),
        },
      });
      return reply.status(200).send({ event: requeued });
    },
  });
}
