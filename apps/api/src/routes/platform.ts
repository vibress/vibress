import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  requireStaffSession,
  requirePermission,
  requirePlatformPluginOperator,
  validateOrigin,
} from "../middleware/auth";
import {
  integrationsService,
  webhooksService,
  pluginsService,
} from "../services";
import {
  IntegrationDomainError,
  IntegrationStatus,
} from "@vibress/integrations";
import { WebhookDomainError } from "@vibress/webhooks";
import {
  PluginDomainError,
  reconcileInterruptedPluginLifecycle,
} from "@vibress/plugins";
import { z } from "zod";
import { isPlatformPluginOperator } from "@vibress/security";
import {
  PluginPublicationParamsSchema,
  PluginPublicationSecretParamsSchema,
  PluginPublicationActivationSchema,
  PluginPublicationStateSchema,
  PluginPublicationSettingsUpdateSchema,
  PluginPublicationSettingsResponseSchema,
  OperatorTrustedPluginRegisterSchema,
  OperatorTrustedPluginCatalogResponseSchema,
  PluginLifecycleRecoverySchema,
} from "@vibress/api-contracts";
import { getConfig } from "@vibress/config";

type IntegrationCreateBody = {
  key?: string;
  type?: string;
  name?: string;
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
};

type IntegrationUpdateBody = {
  name?: string;
  status?: IntegrationStatus;
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
};

type ApiKeyCreateBody = {
  name?: string;
  scopes?: string[];
  integrationId?: string;
  expiresAt?: string;
};

type WebhookEndpointCreateBody = {
  name?: string;
  url?: string;
  secret?: string;
  eventTypes?: string[];
};

type WebhookEndpointUpdateBody = {
  name?: string;
  url?: string;
  secret?: string;
  enabled?: boolean;
  eventTypes?: string[];
};

type WebhookDeliveryListQuery = {
  endpointId?: string;
  status?: string;
  limit?: string;
  offset?: string;
};

type PluginRegisterBody = { manifest?: unknown };
type PluginSettingsBody = { settings?: Record<string, unknown> };

const sendError = (
  reply: FastifyReply,
  code: string,
  message: string,
  requestId: string,
  status = 400,
) => reply.status(status).send({ errors: [{ code, message, requestId }] });

export async function adminIntegrationRoutes(fastify: FastifyInstance) {
  // ---------------- Integrations ----------------
  fastify.get("/integrations", {
    preHandler: [requireStaffSession, requirePermission("integrations.read")],
    handler: async (req, reply) => {
      const integrations = await integrationsService.listIntegrations();
      return reply
        .status(200)
        .send({
          integrations: integrations.map((i) =>
            integrationsService.maskIntegration(i),
          ),
        });
    },
  });

  fastify.post("/integrations", {
    preHandler: [
      requireStaffSession,
      requirePermission("integrations.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const body = (req.body ?? {}) as IntegrationCreateBody;
      if (!body.key || !body.type || !body.name) {
        return sendError(
          reply,
          "VALIDATION_ERROR",
          "key, type, and name are required",
          req.id,
        );
      }
      try {
        const integration = await integrationsService.createIntegration(
          {
            key: body.key,
            type: body.type,
            name: body.name,
            config: body.config || {},
            secrets: body.secrets || {},
          },
          req.user!.id,
        );
        return reply
          .status(201)
          .send({
            integration: integrationsService.maskIntegration(integration),
          });
      } catch (err: unknown) {
        if (err instanceof IntegrationDomainError)
          return sendError(reply, err.code, err.message, req.id);
        throw err;
      }
    },
  });

  fastify.patch("/integrations/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("integrations.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as IntegrationUpdateBody | undefined;
      try {
        const update: Parameters<
          typeof integrationsService.updateIntegration
        >[1] = {};
        if (body?.name !== undefined) update.name = body.name;
        if (body?.status !== undefined) update.status = body.status;
        if (body?.config !== undefined) update.config = body.config;
        if (body?.secrets !== undefined) update.secrets = body.secrets;
        const integration = await integrationsService.updateIntegration(
          id,
          update,
          req.user!.id,
        );
        return reply
          .status(200)
          .send({
            integration: integrationsService.maskIntegration(integration),
          });
      } catch (err: unknown) {
        if (err instanceof IntegrationDomainError) {
          return sendError(
            reply,
            err.code,
            err.message,
            req.id,
            err.code === "INTEGRATION_NOT_FOUND" ? 404 : 400,
          );
        }
        throw err;
      }
    },
  });

  // ---------------- API Keys ----------------
  fastify.get("/api-keys", {
    preHandler: [requireStaffSession, requirePermission("api_keys.read")],
    handler: async (req, reply) => {
      const keys = await integrationsService.listApiKeys();
      return reply.status(200).send({
        keys: keys.map((k) => ({
          id: k.id,
          name: k.name,
          prefix: k.prefix,
          scopes: k.scopes,
          integrationId: k.integrationId,
          lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
          expiresAt: k.expiresAt ? k.expiresAt.toISOString() : null,
          revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
          createdAt: k.createdAt.toISOString(),
        })),
      });
    },
  });

  fastify.post("/api-keys", {
    preHandler: [
      requireStaffSession,
      requirePermission("api_keys.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const body = (req.body ?? {}) as ApiKeyCreateBody;
      if (
        !body.name ||
        !Array.isArray(body.scopes) ||
        body.scopes.length === 0
      ) {
        return sendError(
          reply,
          "VALIDATION_ERROR",
          "name and at least one scope are required",
          req.id,
        );
      }
      try {
        const created = await integrationsService.createApiKey(
          {
            name: body.name,
            scopes: body.scopes,
            integrationId: body.integrationId || null,
            expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
          },
          req.user!.id,
        );
        // Raw secret returned exactly once
        return reply.status(201).send({ key: created });
      } catch (err: unknown) {
        if (err instanceof IntegrationDomainError)
          return sendError(reply, err.code, err.message, req.id);
        throw err;
      }
    },
  });

  fastify.post("/api-keys/:id/revoke", {
    preHandler: [
      requireStaffSession,
      requirePermission("api_keys.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      await integrationsService.revokeApiKey(id, req.user!.id);
      return reply.status(200).send({ success: true });
    },
  });

  // ---------------- Webhook Endpoints ----------------
  fastify.get("/webhook-endpoints", {
    preHandler: [requireStaffSession, requirePermission("webhooks.read")],
    handler: async (req, reply) => {
      const endpoints = await webhooksService.listEndpoints(
        req.publicationContext?.publicationId,
      );
      return reply
        .status(200)
        .send({
          endpoints: endpoints.map((e) => webhooksService.maskEndpoint(e)),
        });
    },
  });

  fastify.post("/webhook-endpoints", {
    preHandler: [
      requireStaffSession,
      requirePermission("webhooks.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const body = (req.body ?? {}) as WebhookEndpointCreateBody;
      if (
        !body.name ||
        !body.url ||
        !Array.isArray(body.eventTypes) ||
        body.eventTypes.length === 0
      ) {
        return sendError(
          reply,
          "VALIDATION_ERROR",
          "name, url, and eventTypes are required",
          req.id,
        );
      }
      try {
        const endpoint = await webhooksService.createEndpoint(
          {
            name: body.name,
            url: body.url,
            secret: body.secret || null,
            eventTypes: body.eventTypes,
          },
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        return reply
          .status(201)
          .send({ endpoint: webhooksService.maskEndpoint(endpoint) });
      } catch (err: unknown) {
        if (err instanceof WebhookDomainError)
          return sendError(reply, err.code, err.message, req.id);
        throw err;
      }
    },
  });

  fastify.patch("/webhook-endpoints/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("webhooks.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as WebhookEndpointUpdateBody | undefined;
      try {
        const update: Parameters<typeof webhooksService.updateEndpoint>[1] = {};
        if (body?.name !== undefined) update.name = body.name;
        if (body?.url !== undefined) update.url = body.url;
        if (body?.secret !== undefined) update.secret = body.secret;
        if (body?.enabled !== undefined) update.enabled = body.enabled;
        if (body?.eventTypes !== undefined) update.eventTypes = body.eventTypes;
        const endpoint = await webhooksService.updateEndpoint(
          id,
          update,
          req.user!.id,
          req.publicationContext?.publicationId,
        );
        return reply
          .status(200)
          .send({ endpoint: webhooksService.maskEndpoint(endpoint) });
      } catch (err: unknown) {
        if (err instanceof WebhookDomainError) {
          return sendError(
            reply,
            err.code,
            err.message,
            req.id,
            err.code === "WEBHOOK_NOT_FOUND" ? 404 : 400,
          );
        }
        throw err;
      }
    },
  });

  fastify.delete("/webhook-endpoints/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("webhooks.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      await webhooksService.deleteEndpoint(
        id,
        req.user!.id,
        req.publicationContext?.publicationId,
      );
      return reply.status(200).send({ success: true });
    },
  });

  fastify.get("/webhook-deliveries", {
    preHandler: [requireStaffSession, requirePermission("webhooks.read")],
    handler: async (req, reply) => {
      const query = (req.query ?? {}) as WebhookDeliveryListQuery;
      const params: {
        endpointId?: string;
        status?: string;
        publicationId?: string;
        limit: number;
        offset: number;
      } = {
        limit: query.limit ? parseInt(query.limit, 10) : 50,
        offset: query.offset ? parseInt(query.offset, 10) : 0,
      };
      if (query.endpointId) params.endpointId = query.endpointId;
      if (query.status) params.status = query.status;
      if (req.publicationContext?.publicationId)
        params.publicationId = req.publicationContext.publicationId;
      const result = await webhooksService.listDeliveries(params);
      return reply.status(200).send({
        deliveries: result.deliveries.map((d) => ({
          id: d.id,
          endpointId: d.endpointId,
          eventId: d.eventId,
          eventType: d.eventType,
          status: d.status,
          attemptCount: d.attemptCount,
          lastError: d.lastError,
          responseStatus: d.responseStatus,
          createdAt: d.createdAt.toISOString(),
        })),
        total: result.total,
      });
    },
  });

  // ---------------- Plugins ----------------
  fastify.get("/plugins", {
    preHandler: [requireStaffSession, requirePermission("plugins.read")],
    handler: async (req, reply) => {
      const plugins = await pluginsService.listPluginsForPublication(
        req.publicationContext?.publicationId,
      );
      return reply.status(200).send({
        plugins,
        platformOperator: isPlatformPluginOperator(req.roles, req.permissions),
      });
    },
  });

  fastify.get("/plugins/trusted-available", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.read"),
      requirePlatformPluginOperator,
    ],
    handler: async (req, reply) => {
      try {
        const approved = await pluginsService.listOperatorManifests();
        const result = OperatorTrustedPluginCatalogResponseSchema.safeParse({ plugins: approved });
        if (!result.success) {
          return sendError(reply, "PLUGIN_REGISTRY_UNAVAILABLE",
            "Trusted plugin registry is unavailable", req.id, 503);
        }
        return reply.status(200).send(result.data);
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id, 503);
        }
        throw err;
      }
    },
  });

  fastify.post("/plugins/register-trusted", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      requirePlatformPluginOperator,
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const parsed = OperatorTrustedPluginRegisterSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(reply, "VALIDATION_ERROR", "Invalid approved plugin identifier", req.id, 400);
      }
      try {
        const plugin = await pluginsService.registerOperatorPlugin(
          parsed.data.manifestId, req.user!.id, parsed.data.expectedReleaseId,
          parsed.data.acknowledgeUpgrade === true,
          { actorUserId: req.user!.id, requestId: req.id },
        );
        return reply.status(201).send({ plugin });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_REGISTRY_UNAVAILABLE" ? 503 :
            err.code === "PLUGIN_RELEASE_CHANGED" ||
            err.code === "PLUGIN_UPGRADE_REVIEW_REQUIRED" ||
            err.code === "PLUGIN_UPDATE_REQUIRES_DEACTIVATION" ||
            err.code === "PLUGIN_TRANSITION_IN_PROGRESS" ? 409 : 403);
        }
        throw err;
      }
    },
  });

  fastify.post("/plugins/register", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      requirePlatformPluginOperator,
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const body = (req.body ?? {}) as PluginRegisterBody;
      if (!body.manifest)
        return sendError(
          reply,
          "VALIDATION_ERROR",
          "manifest is required",
          req.id,
        );
      try {
        const plugin = await pluginsService.registerPlugin(
          body.manifest,
          req.user!.id, undefined,
          { actorUserId: req.user!.id, requestId: req.id },
        );
        return reply.status(201).send({ plugin });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError)
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_UPDATE_REQUIRES_DEACTIVATION" ||
            err.code === "PLUGIN_SETTINGS_SCHEMA_MIGRATION_REQUIRED" ||
            err.code === "PLUGIN_TRANSITION_IN_PROGRESS" ? 409 :
            err.code === "PLUGIN_NOT_TRUSTED" ? 403 : 400);
        throw err;
      }
    },
  });

  fastify.post("/plugins/:id/activate", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      requirePlatformPluginOperator,
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const plugin = await pluginsService.activatePlugin(
          id, req.user!.id, { actorUserId: req.user!.id, requestId: req.id },
        );
        return reply.status(200).send({ plugin });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          const status =
            err.code === "PLUGIN_NOT_FOUND" ? 404 :
            err.code === "PLUGIN_TRANSITION_IN_PROGRESS" || err.code === "PLUGIN_RESTART_REQUIRED" ? 409 :
            err.code === "PLUGIN_LOCKFILE_UNAVAILABLE" ? 503 :
            err.code === "PLUGIN_NOT_TRUSTED" ? 403 : 400;
          return sendError(
            reply,
            err.code,
            err.message,
            req.id,
            status,
          );
        }
        throw err;
      }
    },
  });

  fastify.post("/plugins/:id/deactivate", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      requirePlatformPluginOperator,
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const plugin = await pluginsService.deactivatePlugin(
          id, req.user!.id, { actorUserId: req.user!.id, requestId: req.id },
        );
        return reply.status(200).send({ plugin });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          const status =
            err.code === "PLUGIN_NOT_FOUND" ? 404 :
            err.code === "PLUGIN_TRANSITION_IN_PROGRESS" || err.code === "PLUGIN_RESTART_REQUIRED" ? 409 :
            err.code === "PLUGIN_LOCKFILE_UNAVAILABLE" ? 503 :
            err.code === "PLUGIN_NOT_TRUSTED" ? 403 : 400;
          return sendError(
            reply, err.code, err.message, req.id, status,
          );
        }
        throw err;
      }
    },
  });

  fastify.post("/plugins/:id/recover", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      requirePlatformPluginOperator,
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const params = PluginPublicationParamsSchema.safeParse(req.params);
      const confirmation = PluginLifecycleRecoverySchema.safeParse(req.body);
      if (!params.success || !confirmation.success) {
        return sendError(reply, "VALIDATION_ERROR", "Explicit recovery confirmation required", req.id, 400);
      }
      try {
        const plugin = await pluginsService.recoverPluginLifecycle(
          params.data.id, req.user!.id, confirmation.data.confirmAllRuntimesStopped,
        );
        return reply.status(200).send({ plugin });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(
            reply,
            err.code,
            err.message,
            req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 :
            err.code.startsWith("PLUGIN_RECOVERY_") ||
            err.code === "PLUGIN_NOT_IN_TRANSITION" ? 409 : 400,
          );
        }
        throw err;
      }
    },
  });

  fastify.post("/plugins/:id/reconcile-lifecycle", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      requirePlatformPluginOperator,
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const params = PluginPublicationParamsSchema.safeParse(req.params);
      const body = z
        .object({ reason: z.string().trim().min(3).max(500) })
        .safeParse(req.body);
      if (!params.success || !body.success) {
        return sendError(
          reply,
          "VALIDATION_ERROR",
          "Valid plugin id and reconciliation reason (min 3 chars) are required",
          req.id,
          400,
        );
      }
      try {
        const report = await reconcileInterruptedPluginLifecycle({
          pluginId: params.data.id,
          actorId: req.user!.id,
          reason: body.data.reason,
          requestId: req.id,
        });
        return reply.status(200).send({ report });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("PLUGIN_NOT_FOUND:")) {
          return sendError(reply, "PLUGIN_NOT_FOUND", message, req.id, 404);
        }
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id, 409);
        }
        throw err;
      }
    },
  });

  // Scoped external-plugin activation. Publication is resolved exclusively
  // from requireStaffSession, never a caller-controlled tenant ID.
  fastify.get("/plugins/:id/publication-state", {
    preHandler: [requireStaffSession, requirePermission("plugins.read")],
    handler: async (req, reply) => {
      const params = PluginPublicationParamsSchema.safeParse(req.params);
      if (!params.success) {
        return sendError(reply, "VALIDATION_ERROR", "Invalid plugin ID", req.id, 400);
      }
      const publicationId = req.publicationContext?.publicationId;
      if (!publicationId) {
        return sendError(reply, "PUBLICATION_ACCESS_DENIED", "Publication required", req.id, 403);
      }
      try {
        const enabled = await pluginsService.isPublicationEnabled(params.data.id, publicationId);
        return reply.status(200).send(PluginPublicationStateSchema.parse({
          pluginId: params.data.id, publicationId, enabled,
        }));
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 : 400);
        }
        throw err;
      }
    },
  });

  fastify.patch("/plugins/:id/publication-state", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const params = PluginPublicationParamsSchema.safeParse(req.params);
      const body = PluginPublicationActivationSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        return sendError(reply, "VALIDATION_ERROR", "Invalid publication activation request", req.id, 400);
      }
      const publicationId = req.publicationContext?.publicationId;
      if (!publicationId) {
        return sendError(reply, "PUBLICATION_ACCESS_DENIED", "Publication required", req.id, 403);
      }
      try {
        const enabled = await pluginsService.setPublicationEnabled(
          params.data.id, publicationId, body.data.enabled,
          { actorUserId: req.user!.id, requestId: req.id },
        );
        return reply.status(200).send(PluginPublicationStateSchema.parse({
          pluginId: params.data.id, publicationId, enabled,
        }));
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 :
            err.code === "PLUGIN_INACTIVE" || err.code === "PLUGIN_LEGACY_GLOBAL" ? 409 : 400);
        }
        throw err;
      }
    },
  });

  fastify.get("/plugins/:id/publication-settings", {
    preHandler: [requireStaffSession, requirePermission("plugins.read")],
    handler: async (req, reply) => {
      const params = PluginPublicationParamsSchema.safeParse(req.params);
      if (!params.success) {
        return sendError(reply, "VALIDATION_ERROR", "Invalid plugin ID", req.id, 400);
      }
      const publicationId = req.publicationContext?.publicationId;
      if (!publicationId) {
        return sendError(reply, "PUBLICATION_ACCESS_DENIED", "Publication required", req.id, 403);
      }
      try {
        const settings = await pluginsService.listPublicationSettings(
          params.data.id, publicationId,
        );
        return reply.status(200).send(PluginPublicationSettingsResponseSchema.parse({ settings }));
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 : 409);
        }
        throw err;
      }
    },
  });

  fastify.patch("/plugins/:id/publication-settings", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const params = PluginPublicationParamsSchema.safeParse(req.params);
      const body = PluginPublicationSettingsUpdateSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        return sendError(reply, "VALIDATION_ERROR", "Invalid plugin settings", req.id, 400);
      }
      const publicationId = req.publicationContext?.publicationId;
      if (!publicationId) {
        return sendError(reply, "PUBLICATION_ACCESS_DENIED", "Publication required", req.id, 403);
      }
      try {
        await pluginsService.setPublicationSettings(
          params.data.id, publicationId, body.data.settings,
          { actorUserId: req.user!.id, requestId: req.id },
        );
        return reply.status(200).send({ success: true });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 :
            err.code === "PLUGIN_SETTING_INVALID" || err.code === "PLUGIN_SETTING_UNKNOWN"
              ? 400 : 409);
        }
        throw err;
      }
    },
  });

  // Explicit revocation: PATCH with null/empty means "keep existing secret".
  // Only a publication-local owner/admin with plugins.manage can revoke.
  fastify.delete("/plugins/:id/publication-settings/:key", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const params = PluginPublicationSecretParamsSchema.safeParse(req.params);
      if (!params.success) {
        return sendError(reply, "VALIDATION_ERROR", "Invalid plugin secret", req.id, 400);
      }
      const publicationId = req.publicationContext?.publicationId;
      const role = req.publicationContext?.role;
      if (!publicationId || (role !== "owner" && role !== "admin") || !req.user) {
        return sendError(reply, "PUBLICATION_ACCESS_DENIED", "Publication owner/admin required", req.id, 403);
      }
      try {
        await pluginsService.revokePublicationSecret(
          params.data.id, publicationId, params.data.key,
          { actorUserId: req.user.id, requestId: req.id },
        );
        return reply.code(204).send();
      } catch (error: unknown) {
        if (error instanceof PluginDomainError) {
          return sendError(reply, error.code, error.message, req.id,
            error.code === "PLUGIN_NOT_FOUND" ? 404 :
              error.code === "PLUGIN_SETTING_INVALID" ? 400 :
                error.code === "PLUGIN_PUBLICATION_INACTIVE" ? 404 : 409);
        }
        throw error;
      }
    },
  });

  fastify.post("/plugins/:id/settings", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as PluginSettingsBody;
      if (!body.settings || typeof body.settings !== "object") {
        return sendError(
          reply,
          "VALIDATION_ERROR",
          "settings object is required",
          req.id,
        );
      }
      try {
        await pluginsService.setSettings(id, body.settings);
        return reply.status(200).send({ success: true });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError)
          return sendError(
            reply, err.code, err.message, req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 : 409,
          );
        throw err;
      }
    },
  });

  fastify.get("/plugins/:id/settings", {
    preHandler: [requireStaffSession, requirePermission("plugins.read")],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const settings = await pluginsService.listSettings(id);
        return reply.status(200).send({ settings });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 : 409);
        }
        throw err;
      }
    },
  });

  fastify.delete("/plugins/:id", {
    preHandler: [
      requireStaffSession,
      requirePermission("plugins.manage"),
      requirePlatformPluginOperator,
      validateOrigin,
    ],
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        await pluginsService.unregisterPlugin(id, req.user!.id);
        return reply.status(200).send({ success: true });
      } catch (err: unknown) {
        if (err instanceof PluginDomainError) {
          return sendError(reply, err.code, err.message, req.id,
            err.code === "PLUGIN_NOT_FOUND" ? 404 : 409);
        }
        throw err;
      }
    },
  });
}

// ---------------- Machine API key auth ----------------
export interface MachineAuthResult {
  keyId: string;
  name: string;
  scopes: string[];
}

export async function requireMachineKey(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<MachineAuthResult | undefined> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    await reply
      .status(401)
      .send({
        errors: [
          {
            code: "AUTHENTICATION_REQUIRED",
            message: "Machine authentication required",
            requestId: req.id,
          },
        ],
      });
    return undefined;
  }
  const rawSecret = header.slice("Bearer ".length).trim();
  const session = await integrationsService.authenticateApiKey(rawSecret);
  if (!session) {
    // Generic invalid-credential response
    await reply
      .status(401)
      .send({
        errors: [
          {
            code: "AUTHENTICATION_REQUIRED",
            message: "Invalid credentials",
            requestId: req.id,
          },
        ],
      });
    return undefined;
  }
  return { keyId: session.keyId, name: session.name, scopes: session.scopes };
}

export function requireMachineScope(scope: string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = req.machineAuth;
    if (!auth) {
      return reply
        .status(401)
        .send({
          errors: [
            {
              code: "AUTHENTICATION_REQUIRED",
              message: "Machine authentication required",
              requestId: req.id,
            },
          ],
        });
    }
    if (!auth.scopes.includes(scope)) {
      return reply
        .status(403)
        .send({
          errors: [
            {
              code: "SCOPE_DENIED",
              message: `Scope ${scope} required`,
              requestId: req.id,
            },
          ],
        });
    }
  };
}

export async function machineApiRoutes(fastify: FastifyInstance) {
  // Machine-only surface, authenticated via API key (separate from staff/member sessions)
  fastify.get("/status", {
    preHandler: [
      async (req, reply) => {
        const result = await requireMachineKey(req, reply);
        if (!result) return reply;
        req.machineAuth = result;
      },
    ],
    handler: async (req, reply) => {
      return reply
        .status(200)
        .send({ status: "ok", principal: req.machineAuth!.name });
    },
  });

  fastify.post("/events", {
    config: {
      rateLimit: { max: getConfig().isTest ? 200 : 60, timeWindow: "1 minute" },
    },
    preHandler: [
      async (req, reply) => {
        const result = await requireMachineKey(req, reply);
        if (!result) return reply;
        req.machineAuth = result;
      },
      requireMachineScope("content.read"),
    ],
    handler: async (_req, reply) => {
      return reply.status(200).send({ accepted: true });
    },
  });
}
