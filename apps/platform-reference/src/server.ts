import Fastify, { type FastifyInstance } from "fastify";
import {
  asTenantId,
  InMemoryApplicationRegistry,
  type ApplicationDefinition,
  type ApplicationId,
  type HttpMethod,
  type InstallationId,
  type TenantId,
} from "@vibress/platform-kernel";
import {
  RouteExecutor,
  type PolicyEngine,
  type ReadyV2AuthorityFence,
  type TenantUnitOfWorkRunner,
} from "@vibress/tenancy";
import type { PlatformMembershipResolver } from "@vibress/database";
import type { ReferenceTokenDirectory } from "./token-directory";
import { IdentityDeniedError, type ProductionOidcAuthenticationAdapter } from "./production-oidc-authentication-adapter";
import { isReferenceActionHttpErrorBody } from "./application";

export interface ReferenceServerOptions {
  readonly application: ApplicationDefinition;
  readonly membershipResolver: PlatformMembershipResolver;
  readonly unitOfWork: TenantUnitOfWorkRunner;
  readonly tokens?: ReferenceTokenDirectory;
  readonly oidc?: ProductionOidcAuthenticationAdapter;
  readonly installationId: InstallationId;
  readonly policy: PolicyEngine;
  readonly policyVersion: string;
  readonly kernelVersion?: string;
  readonly installationTenantAuthority?: {
    isTenantBound(
      installationId: InstallationId,
      applicationId: ApplicationId,
      tenantId: TenantId,
    ): Promise<boolean>;
  };
  readonly readyV2Fence?: ReadyV2AuthorityFence;
  readonly onUnexpectedError?: (error: unknown) => void;
}

export interface ReferenceServer {
  readonly app: FastifyInstance;
  readonly executor: RouteExecutor;
}

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, value] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !value) return null;
  const token = value.trim();
  return token === "" ? null : token;
}

/**
 * Wires the serving process:
 * 1. build the in-memory registry from deployed code;
 * 2. serve every request through the kernel route executor.
 *
 * Persistence is an operator provisioning concern. The serving process only
 * verifies the provisioned identity read-only before this is called.
 */
export async function createReferenceServer(
  options: ReferenceServerOptions,
): Promise<ReferenceServer> {
  if (Boolean(options.tokens) === Boolean(options.oidc)) throw new Error("Exactly one platform authentication adapter is required");
  const registry = new InMemoryApplicationRegistry(
    [options.application],
    options.kernelVersion ?? "1.2.0",
  );
  const executor = new RouteExecutor({
    registry,
    policy: options.policy,
    unitOfWork: options.unitOfWork,
    scopeResolver: options.membershipResolver,
    policyVersion: options.policyVersion,
    ...(options.installationTenantAuthority
      ? { installationTenantAuthority: options.installationTenantAuthority }
      : {}),
    ...(options.readyV2Fence ? { readyV2Fence: options.readyV2Fence } : {}),
    ...(options.onUnexpectedError
      ? { onUnexpectedError: options.onUnexpectedError }
      : {}),
  });

  // A nonzero handlerTimeout is unsafe for streamed responses in Fastify
  // versions <5.12.8 (GHSA-3qgw-9275-xf8w).
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, handlerTimeout: 0 });
  app.all("/*", async (request, reply) => {
    let tenantId: TenantId | null = null;
    const rawTenant = request.headers["x-tenant-id"];
    if (typeof rawTenant === "string" && rawTenant.trim() !== "") {
      try {
        tenantId = asTenantId(rawTenant.trim());
      } catch {
        return reply.status(400).send({
          error: {
            code: "invalid_tenant",
            message: "x-tenant-id is not a valid tenant identifier",
          },
        });
      }
    }

    const token = bearerToken(request.headers.authorization);
    let principal = null;
    if (token) {
      try {
        principal = options.oidc
          ? await options.oidc.authenticate({ token, tenantId: tenantId ?? "", applicationId: options.application.id, installationId: options.installationId })
          : options.tokens?.resolve(token) ?? null;
      } catch (error) {
        const unavailable = error instanceof IdentityDeniedError &&
          ["revocation_unavailable", "membership_unavailable", "identity_unavailable", "scope_unavailable", "jwks_unavailable"].includes(error.code);
        const deniedScope = error instanceof IdentityDeniedError &&
          ["tenant_denied", "installation_tenant_denied"].includes(error.code);
        return reply.status(unavailable ? 503 : deniedScope ? 403 : 401).send({ error: {
          code: unavailable ? "identity_unavailable" : deniedScope ? "tenant_denied" : "authentication_required",
          message: unavailable ? "Identity authorization is unavailable" : deniedScope ? "Tenant or installation scope is not authorized" : "Authentication required",
        } });
      }
    }
    const result = await executor.execute({
      method: request.method as HttpMethod,
      path: request.url,
      principal,
      tenantId,
      installationId: options.installationId,
      requestId: request.id,
      body: request.body,
    });
    if (result.status === 200 && isReferenceActionHttpErrorBody(result.body)) {
      return reply.status(result.body.status).send({ error: result.body.error });
    }
    return reply.status(result.status).send(result.body);
  });

  app.setErrorHandler((error, _request, reply) => {
    options.onUnexpectedError?.(error);
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 400) {
      return reply.status(400).send({
        error: {
          code: "invalid_request",
          message: "request could not be parsed",
        },
      });
    }
    return reply.status(500).send({
      error: { code: "internal_error", message: "the request failed" },
    });
  });

  return { app, executor };
}
