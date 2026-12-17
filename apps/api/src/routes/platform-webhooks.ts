import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  PgInboxStore,
  WorkflowExecutionError,
  assertTenantEntitlementQuota,
  processInboxEvent,
  verifyWebhookSignature,
} from "@vibress/events";

export interface PlatformWebhookEventContext {
  readonly installationId: string;
  readonly applicationId: string;
  readonly tenantId: string;
  readonly eventId: string;
  readonly schemaVersion: number;
  readonly metric?: string;
  readonly requestedQuota?: number;
  readonly payload: Record<string, unknown>;
  readonly client: PoolClient;
}

export interface PlatformWebhookRoutesOptions {
  readonly pool: Pool;
  readonly resolveSecret: (
    installationId: string,
    applicationId: string,
    tenantId: string,
  ) => Promise<string | null>;
  readonly supportedSchemaVersions?: readonly number[];
  readonly toleranceMs?: number;
  readonly nowMs?: () => number;
  readonly onEvent?: (ctx: PlatformWebhookEventContext) => Promise<void>;
}

export function registerPlatformWebhookRoutes(
  app: FastifyInstance,
  options: PlatformWebhookRoutesOptions,
): void {
  const supportedVersions = options.supportedSchemaVersions ?? [1];
  const inbox = new PgInboxStore(options.pool);

  app.register(
    (instance, _opts, done) => {
      instance.addContentTypeParser(
        "application/json",
        { parseAs: "buffer" },
        (_req, body, next) => {
          next(null, body);
        },
      );

      instance.post<{
        Params: {
          installationId: string;
          applicationId: string;
          tenantId: string;
        };
      }>(
        "/platform/:installationId/:applicationId/:tenantId",
        async (request, reply) => {
          const { installationId, applicationId, tenantId } = request.params;
          const secret = await options.resolveSecret(
            installationId,
            applicationId,
            tenantId,
          );
          if (!secret) {
            return reply.status(503).send({
              error: "PLATFORM_WEBHOOK_DISABLED",
              message: "Platform webhook secret is not configured",
            });
          }

          const rawBody = request.body as Buffer | undefined;
          if (!rawBody || rawBody.length === 0) {
            return reply.status(400).send({
              error: "BAD_REQUEST",
              message: "Missing webhook payload",
            });
          }

          const signatureHeader = request.headers["x-vibress-signature"];
          const timestampHeader = request.headers["x-vibress-timestamp"];
          const signatureHex =
            typeof signatureHeader === "string" ? signatureHeader.trim() : "";
          const timestampMs =
            typeof timestampHeader === "string" ? Number(timestampHeader) : NaN;

          if (!signatureHex || !Number.isFinite(timestampMs)) {
            return reply.status(401).send({
              error: "WEBHOOK_SIGNATURE_INVALID",
              message: "Missing webhook signature or timestamp header",
            });
          }

          try {
            verifyWebhookSignature({
              payload: rawBody.toString("utf8"),
              signatureHex,
              timestampMs,
              nowMs: options.nowMs ? options.nowMs() : Date.now(),
              secret,
              ...(options.toleranceMs !== undefined
                ? { toleranceMs: options.toleranceMs }
                : {}),
            });
          } catch (err: unknown) {
            if (err instanceof WorkflowExecutionError) {
              return reply.status(401).send({
                error: err.code,
                message: err.message,
              });
            }
            throw err;
          }

          let parsed: Record<string, unknown>;
          try {
            const candidate: unknown = JSON.parse(rawBody.toString("utf8"));
            if (
              !candidate ||
              typeof candidate !== "object" ||
              Array.isArray(candidate)
            ) {
              return reply.status(400).send({
                error: "BAD_REQUEST",
                message: "Webhook body must be a JSON object",
              });
            }
            parsed = candidate as Record<string, unknown>;
          } catch {
            return reply.status(400).send({
              error: "BAD_REQUEST",
              message: "Invalid JSON webhook payload",
            });
          }

          const eventId =
            typeof parsed.eventId === "string" ? parsed.eventId.trim() : "";
          const schemaVersion =
            typeof parsed.schemaVersion === "number" &&
            Number.isInteger(parsed.schemaVersion)
              ? parsed.schemaVersion
              : 1;
          const metric =
            typeof parsed.metric === "string" && parsed.metric.trim().length > 0
              ? parsed.metric.trim()
              : undefined;
          const requestedQuota =
            typeof parsed.requestedQuota === "number" &&
            Number.isInteger(parsed.requestedQuota) &&
            parsed.requestedQuota > 0
              ? parsed.requestedQuota
              : 1;

          if (!eventId) {
            return reply.status(400).send({
              error: "BAD_REQUEST",
              message: "eventId is required",
            });
          }

          try {
            const result = await processInboxEvent(
              inbox,
              installationId,
              {
                installationId,
                applicationId,
                tenantId,
                eventId,
                schemaVersion,
              },
              supportedVersions,
              async () => {
                const client = await options.pool.connect();
                try {
                  await client.query("BEGIN");
                  await client.query(
                    `SELECT set_config('vibress.installation_id', $1, true),
                            set_config('vibress.application_id', $2, true),
                            set_config('vibress.tenant_id', $3, true)`,
                    [installationId, applicationId, tenantId],
                  );

                  if (metric) {
                    const ent = await client.query<{
                      limit_value: number;
                      used_value: number;
                    }>(
                      `SELECT limit_value, used_value
                         FROM platform_tenant_entitlements
                        WHERE installation_id = $1
                          AND application_id = $2
                          AND tenant_id = $3
                          AND metric = $4
                        FOR UPDATE`,
                      [installationId, applicationId, tenantId, metric],
                    );
                    const row = ent.rows[0];
                    if (!row) {
                      throw new WorkflowExecutionError(
                        "ENTITLEMENT_EXCEEDED",
                        `tenant ${tenantId} has no entitlement configured for ${metric}`,
                      );
                    }
                    assertTenantEntitlementQuota({
                      tenantId,
                      metric,
                      currentUsage: row.used_value,
                      limit: row.limit_value,
                      requested: requestedQuota,
                    });
                    await client.query(
                      `UPDATE platform_tenant_entitlements
                          SET used_value = used_value + $5,
                              updated_at = now()
                        WHERE installation_id = $1
                          AND application_id = $2
                          AND tenant_id = $3
                          AND metric = $4`,
                      [
                        installationId,
                        applicationId,
                        tenantId,
                        metric,
                        requestedQuota,
                      ],
                    );
                  }

                  if (options.onEvent) {
                    await options.onEvent({
                      installationId,
                      applicationId,
                      tenantId,
                      eventId,
                      schemaVersion,
                      ...(metric !== undefined ? { metric, requestedQuota } : {}),
                      payload: parsed,
                      client,
                    });
                  }

                  await client.query("COMMIT");
                } catch (err) {
                  await client.query("ROLLBACK").catch(() => undefined);
                  throw err;
                } finally {
                  client.release();
                }
              },
            );

            return reply.status(200).send({
              status: result.status,
              eventId,
            });
          } catch (err: unknown) {
            if (err instanceof WorkflowExecutionError) {
              const statusCode =
                err.code === "ENTITLEMENT_EXCEEDED"
                  ? 429
                  : err.code === "POISON_EVENT"
                    ? 422
                    : 400;
              return reply.status(statusCode).send({
                error: err.code,
                message: err.message,
              });
            }
            throw err;
          }
        },
      );

      done();
    },
    { prefix: "/api/webhooks/v1" },
  );
}
