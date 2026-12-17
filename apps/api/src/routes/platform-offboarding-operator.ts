import type { FastifyInstance } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  getDb,
  getDbPool,
  platformInstallations,
  platformInstallationTenantBindings,
} from "@vibress/database";
import {
  asApplicationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import {
  LIFECYCLE_SURFACES,
  LifecycleContractError,
  ScopeVerificationError,
  createTenantOffboardingAdapters,
  executePersistedTenantOffboarding,
  validateTenantS3Prefix,
  verifyTenantScope,
  type LifecycleSurface,
  type MembershipRecord,
  type OffboardingDbPool,
  type OffboardingQueueLike,
  type OffboardingS3ClientLike,
} from "@vibress/tenancy";
import {
  requirePermission,
  requirePlatformPluginOperator,
  requireStaffSession,
  validateOrigin,
} from "../middleware/auth";

export interface AdminOffboardingOperatorRoutesOptions {
  readonly pool?: OffboardingDbPool;
  /**
   * Fail-closed default: `false` unless explicitly enabled via options or
   * `VIBRESS_ALLOW_DESTRUCTIVE_OFFBOARDING=true`.
   */
  readonly allowDestructiveOffboarding?: boolean;
  readonly validateScope?: (
    publicationId: string,
    applicationId?: string,
    installationId?: string,
  ) => Promise<boolean>;
  readonly queues?: readonly OffboardingQueueLike[];
  readonly s3Client?: OffboardingS3ClientLike;
}

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  applicationId: z.string().trim().min(1).max(128).optional(),
  installationId: z.string().trim().min(1).max(128).optional(),
});

const ExecuteBodySchema = z.object({
  applicationId: z.string().trim().min(1).max(128),
  installationId: z.string().trim().min(1).max(128),
  reason: z.string().trim().min(3).max(500),
  surfaces: z
    .array(z.enum(LIFECYCLE_SURFACES))
    .min(1)
    .max(LIFECYCLE_SURFACES.length)
    .optional(),
  legalHold: z.boolean().optional(),
  legalHoldRelease: z
    .object({
      reason: z.string().trim().min(3).max(500),
    })
    .optional(),
  executeDestructive: z.boolean().optional(),
  destructiveReason: z.string().trim().min(3).max(500).optional(),
  s3Prefix: z.string().max(512).optional(),
});

async function defaultValidateInstallationScope(
  publicationId: string,
  applicationId?: string,
  installationId?: string,
): Promise<boolean> {
  if (!applicationId && !installationId) {
    return true;
  }
  if (!applicationId || !installationId) {
    return false;
  }
  const rows = await getDb()
    .select({ id: platformInstallationTenantBindings.id })
    .from(platformInstallationTenantBindings)
    .innerJoin(
      platformInstallations,
      and(
        eq(platformInstallations.id, platformInstallationTenantBindings.installationId),
        eq(
          platformInstallations.applicationId,
          platformInstallationTenantBindings.applicationId,
        ),
      ),
    )
    .where(
      and(
        eq(platformInstallationTenantBindings.installationId, installationId),
        eq(platformInstallationTenantBindings.applicationId, applicationId),
        eq(platformInstallationTenantBindings.tenantId, publicationId),
        isNull(platformInstallationTenantBindings.revokedAt),
      ),
    )
    .limit(1);
  return rows.length === 1;
}

interface OffboardingJobStatusRow {
  readonly id: string;
  readonly installation_id: string;
  readonly application_id: string;
  readonly tenant_id: string;
  readonly requested_by: string;
  readonly status: string;
  readonly legal_hold: boolean;
  readonly export_manifest_digest: string | null;
  readonly surfaces_json: unknown;
  readonly journal_entries_json: unknown;
  readonly legal_hold_release_json: unknown;
  readonly backup_erasure_claim: string;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}

interface TombstoneRow {
  readonly installation_id: string;
  readonly application_id: string;
  readonly tenant_id: string;
  readonly reason: string;
  readonly digest: string;
  readonly backup_erasure_claim: string;
  readonly offboarded_at: unknown;
}

/**
 * Authenticated operator routes for M02-E11 tenant offboarding status/journal
 * inspection, dry-run/plan execution, and fail-closed destructive execution.
 */
export async function adminOffboardingOperatorRoutes(
  fastify: FastifyInstance,
  options: AdminOffboardingOperatorRoutesOptions = {},
): Promise<void> {
  const resolvePool = (): OffboardingDbPool => options.pool ?? getDbPool();
  const validateScope = options.validateScope ?? defaultValidateInstallationScope;
  const isDestructiveAllowed = (): boolean =>
    options.allowDestructiveOffboarding ??
    process.env.VIBRESS_ALLOW_DESTRUCTIVE_OFFBOARDING === "true";

  fastify.get("/system/offboarding/jobs", {
    preHandler: [
      requireStaffSession,
      requirePermission("system.read"),
      requirePlatformPluginOperator,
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

      const query = ListQuerySchema.safeParse(req.query);
      if (!query.success) {
        return reply.code(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "Invalid offboarding jobs query",
              requestId: req.id,
            },
          ],
        });
      }

      const installAllowed = await validateScope(
        publicationId,
        query.data.applicationId,
        query.data.installationId,
      );
      if (!installAllowed) {
        return reply.code(403).send({
          errors: [
            {
              code: "OFFBOARDING_SCOPE_FORBIDDEN",
              message: "Application and installation scope could not be verified",
              requestId: req.id,
            },
          ],
        });
      }

      const limit = query.data.limit ?? 50;
      const pool = resolvePool();
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await client.query(
          `SELECT set_config('vibress.application_id', $1, true),
                  set_config('vibress.tenant_id', $2, true),
                  set_config('vibress.installation_id', $3, true)`,
          [
            query.data.applicationId ?? "",
            publicationId,
            query.data.installationId ?? "",
          ],
        );

        const jobParams: unknown[] = [publicationId];
        const jobConditions = ["tenant_id = $1"];
        if (query.data.applicationId) {
          jobParams.push(query.data.applicationId);
          jobConditions.push(`application_id = $${jobParams.length}`);
        }
        if (query.data.installationId) {
          jobParams.push(query.data.installationId);
          jobConditions.push(`installation_id = $${jobParams.length}`);
        }
        jobParams.push(limit);

        const jobsRes = await client.query<OffboardingJobStatusRow>(
          `SELECT id, installation_id, application_id, tenant_id, requested_by, status,
                  legal_hold, export_manifest_digest, surfaces_json, journal_entries_json,
                  legal_hold_release_json, backup_erasure_claim, created_at, updated_at
             FROM platform_tenant_offboarding_jobs
            WHERE ${jobConditions.join(" AND ")}
            ORDER BY updated_at DESC
            LIMIT $${jobParams.length}`,
          jobParams,
        );

        const tombstoneParams: unknown[] = [publicationId];
        const tombstoneConditions = ["tenant_id = $1"];
        if (query.data.applicationId) {
          tombstoneParams.push(query.data.applicationId);
          tombstoneConditions.push(`application_id = $${tombstoneParams.length}`);
        }
        if (query.data.installationId) {
          tombstoneParams.push(query.data.installationId);
          tombstoneConditions.push(`installation_id = $${tombstoneParams.length}`);
        }

        const tombstonesRes = await client.query<TombstoneRow>(
          `SELECT installation_id, application_id, tenant_id, reason, digest,
                  backup_erasure_claim, offboarded_at
             FROM platform_tenant_tombstones
            WHERE ${tombstoneConditions.join(" AND ")}
            ORDER BY offboarded_at DESC`,
          tombstoneParams,
        );

        await client.query("COMMIT");

        return reply.status(200).send({
          jobs: jobsRes.rows,
          tombstones: tombstonesRes.rows,
          backupErasureClaim: "NOT_CLAIMED" as const,
        });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  });

  fastify.post("/system/offboarding/execute", {
    preHandler: [
      requireStaffSession,
      requirePermission("system.manage"),
      requirePlatformPluginOperator,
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

      const body = ExecuteBodySchema.safeParse(req.body);
      if (!body.success) {
        return reply.code(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "Invalid tenant offboarding request payload",
              requestId: req.id,
            },
          ],
        });
      }

      const installAllowed = await validateScope(
        publicationId,
        body.data.applicationId,
        body.data.installationId,
      );
      if (!installAllowed) {
        return reply.code(403).send({
          errors: [
            {
              code: "OFFBOARDING_SCOPE_FORBIDDEN",
              message: "Application and installation scope could not be verified",
              requestId: req.id,
            },
          ],
        });
      }

      let validatedS3Prefix: string;
      try {
        validatedS3Prefix = validateTenantS3Prefix(publicationId, body.data.s3Prefix);
      } catch (err) {
        return reply.code(400).send({
          errors: [
            {
              code: "INVALID_S3_PREFIX",
              message: err instanceof Error ? err.message : "Invalid S3 prefix",
              requestId: req.id,
            },
          ],
        });
      }

      const wantsDestructive = body.data.executeDestructive === true;
      const destructiveEnabled = isDestructiveAllowed();

      if (wantsDestructive) {
        if (!destructiveEnabled) {
          return reply.code(403).send({
            errors: [
              {
                code: "DESTRUCTIVE_OFFBOARDING_DISABLED",
                message:
                  "Destructive tenant offboarding is disabled by operator configuration",
                requestId: req.id,
              },
            ],
            backupErasureClaim: "NOT_CLAIMED" as const,
          });
        }
        if (body.data.legalHold === true) {
          return reply.code(409).send({
            errors: [
              {
                code: "LEGAL_HOLD_ACTIVE",
                message:
                  "Destructive tenant offboarding cannot execute while a legal hold is active",
                requestId: req.id,
              },
            ],
            backupErasureClaim: "NOT_CLAIMED" as const,
          });
        }
        if (!body.data.destructiveReason) {
          return reply.code(400).send({
            errors: [
              {
                code: "VALIDATION_ERROR",
                message: "destructiveReason is required for destructive offboarding execution",
                requestId: req.id,
              },
            ],
          });
        }
      }

      const surfaces: readonly LifecycleSurface[] = body.data.surfaces ?? [
        "POSTGRES",
        "QUEUE",
        "BACKUPS",
      ];

      try {
        const applicationId = asApplicationId(body.data.applicationId);
        const tenantId = asTenantId(publicationId);
        const principalId = asPrincipalId(actor);
        const grantedPermissions = ["tenant.offboard"] as const;
        const roles = req.roles ?? ["platform_operator"];

        const principal: VerifiedPrincipal = {
          id: principalId,
          kind: "staff",
          applicationId,
          tenantIds: [tenantId],
          roles,
          permissions: grantedPermissions,
        };
        const membership: MembershipRecord = {
          applicationId,
          tenantId,
          principalId,
          active: true,
          roles,
          permissions: grantedPermissions,
        };
        const scope = verifyTenantScope({
          applicationId,
          tenantId,
          principal,
          membership,
          authorization: {
            allowed: true,
            permissions: grantedPermissions,
            policyVersion: "operator-route-v1",
          },
        });

        const pool = resolvePool();
        const adapters = createTenantOffboardingAdapters({
          pool,
          installationId: body.data.installationId,
          applicationId: body.data.applicationId,
          tenantId: publicationId,
          confirmDestructiveExecution: wantsDestructive && destructiveEnabled,
          legalHold: body.data.legalHold === true,
          s3Prefix: validatedS3Prefix,
          ...(options.queues ? { queues: options.queues } : {}),
          ...(options.s3Client ? { s3Client: options.s3Client } : {}),
        });

        const result = await executePersistedTenantOffboarding({
          pool,
          installationId: body.data.installationId,
          scope,
          legalHold: body.data.legalHold === true,
          ...(body.data.legalHoldRelease
            ? {
                legalHoldRelease: {
                  releasedBy: actor,
                  reason: body.data.legalHoldRelease.reason,
                },
              }
            : {}),
          executeDestructive: wantsDestructive && destructiveEnabled,
          ...(wantsDestructive && body.data.destructiveReason
            ? {
                destructiveAuthorization: {
                  approvedBy: actor,
                  reason: body.data.destructiveReason,
                },
              }
            : {}),
          reason: body.data.reason,
          surfaces,
          exportSqlRows: adapters.exportSqlRows,
          deleteSqlTenantData: adapters.deleteSqlTenantData,
          purgeQueueJobs: adapters.purgeQueueJobs,
          ...(options.s3Client ? { deleteS3Prefix: adapters.deleteS3Prefix } : {}),
        });

        if (wantsDestructive && result.status === "BLOCKED_LEGAL_HOLD") {
          return reply.code(409).send({
            result,
            backupErasureClaim: "NOT_CLAIMED" as const,
            errors: [
              {
                code: "LEGAL_HOLD_ACTIVE",
                message:
                  "Destructive tenant offboarding is blocked by a persisted legal hold",
                requestId: req.id,
              },
            ],
          });
        }

        return reply.status(200).send({
          result,
          backupErasureClaim: "NOT_CLAIMED" as const,
        });
      } catch (err) {
        if (err instanceof LifecycleContractError || err instanceof ScopeVerificationError) {
          const isConflict =
            err.message.includes("tombstoned") || err.message.includes("legal hold");
          return reply.code(isConflict ? 409 : 400).send({
            errors: [
              {
                code: isConflict ? "OFFBOARDING_CONFLICT" : "OFFBOARDING_CONTRACT_ERROR",
                message: err.message,
                requestId: req.id,
              },
            ],
            backupErasureClaim: "NOT_CLAIMED" as const,
          });
        }
        throw err;
      }
    },
  });
}
