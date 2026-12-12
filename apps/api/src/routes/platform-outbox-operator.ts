import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defaultOutboxRepository, type OutboxEventRow } from "@vibress/events";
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

function readStringClaim(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isEventVisibleToScope(
  event: OutboxEventRow,
  scope: {
    publicationId: string;
    applicationId?: string;
    installationId?: string;
  },
): boolean {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const eventPublicationId = readStringClaim(payload, "publicationId");
  if (eventPublicationId && eventPublicationId !== scope.publicationId) {
    return false;
  }
  const eventApplicationId = readStringClaim(payload, "applicationId");
  if (scope.applicationId && eventApplicationId !== scope.applicationId) {
    return false;
  }
  const eventInstallationId = readStringClaim(payload, "installationId");
  if (scope.installationId && eventInstallationId !== scope.installationId) {
    return false;
  }
  return true;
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
      const rawEvents = await defaultOutboxRepository.listQuarantined(
        query.data.limit !== undefined ? { limit: query.data.limit } : {},
      );
      const events = rawEvents.filter((event) =>
        isEventVisibleToScope(event, {
          publicationId,
          ...(query.data.applicationId ? { applicationId: query.data.applicationId } : {}),
          ...(query.data.installationId ? { installationId: query.data.installationId } : {}),
        }),
      );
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
      const candidates = await defaultOutboxRepository.listQuarantined({ limit: 100 });
      const target = candidates.find((event) => event.id === params.id);
      if (
        target &&
        !isEventVisibleToScope(target, {
          publicationId,
          ...(body.data.applicationId ? { applicationId: body.data.applicationId } : {}),
          ...(body.data.installationId ? { installationId: body.data.installationId } : {}),
        })
      ) {
        return reply.code(403).send({
          errors: [
            {
              code: "OUTBOX_SCOPE_FORBIDDEN",
              message: "Quarantined outbox event is outside the authoritative publication/application/installation scope",
              requestId: req.id,
            },
          ],
        });
      }
      const requeued = await defaultOutboxRepository.requeueQuarantined(
        params.id,
        { actor, reason: body.data.reason },
      );
      if (!requeued) {
        return reply.code(404).send({
          errors: [
            {
              code: "OUTBOX_EVENT_NOT_QUARANTINED",
              message: "Quarantined outbox event not found",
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
