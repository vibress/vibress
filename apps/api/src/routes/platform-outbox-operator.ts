import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defaultOutboxRepository } from "@vibress/events";
import {
  requirePermission,
  requireStaffSession,
  validateOrigin,
} from "../middleware/auth";

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const ReplayBodySchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

/**
 * Operator recovery routes for quarantined/poisoned outbox events (M06-E09).
 */
export async function adminOutboxOperatorRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get("/system/outbox/quarantined", {
    preHandler: [requireStaffSession, requirePermission("system.read")],
    handler: async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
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
      const events = await defaultOutboxRepository.listQuarantined(
        query.data.limit !== undefined ? { limit: query.data.limit } : {},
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
      return reply.status(200).send({ event: requeued });
    },
  });
}
