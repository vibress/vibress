import type { ClientBase } from "pg";
import { asPrincipalId, type PrincipalId } from "@vibress/platform-kernel";
import { assertSafePlatformRuntimeRole, provisionPlatformRuntimeRole, type PlatformRuntimeRoleConfig, type RuntimeRoleAttributes } from "./platform-runtime-role";
import type { PlatformRuntimePrivilegeContract } from "./platform-runtime-privilege-contract";

export const PLATFORM_OIDC_IDENTITY_READER_PRIVILEGE_CONTRACT: PlatformRuntimePrivilegeContract = Object.freeze({
  version: 2,
  profile: "platform-oidc-identity-reader-v1",
  schemas: Object.freeze(["public"]),
  relations: Object.freeze([
    Object.freeze({ schema: "public", relation: "platform_principal_oidc_identities", kind: "table" as const, privileges: Object.freeze(["SELECT" as const]) }),
    Object.freeze({ schema: "public", relation: "platform_installation_tenant_bindings", kind: "table" as const, privileges: Object.freeze(["SELECT" as const]) }),
  ]),
  sequences: Object.freeze([]),
  functions: Object.freeze([]),
});

export async function provisionPlatformOidcIdentityReaderRole(client: ClientBase, config: PlatformRuntimeRoleConfig): Promise<void> {
  await provisionPlatformRuntimeRole(client, config, PLATFORM_OIDC_IDENTITY_READER_PRIVILEGE_CONTRACT);
  await client.query(`ALTER ROLE ${client.escapeIdentifier(config.roleName)} NOINHERIT`);
}

export async function assertSafePlatformOidcIdentityReaderRole(client: {
  query: <TRow = unknown>(sql: string, params?: readonly unknown[]) => Promise<{ rows: TRow[] }>;
}): Promise<RuntimeRoleAttributes> {
  return assertSafePlatformRuntimeRole(client, { profile: "oidc_identity_reader" });
}

export class PlatformOidcIdentityIntegrityError extends Error {
  constructor() {
    super("OIDC identity link integrity violation");
    this.name = "PlatformOidcIdentityIntegrityError";
  }
}

/** Resolves only an explicitly provisioned, currently active issuer/subject link. */
export class PlatformOidcPrincipalResolver {
  readonly #client: Pick<ClientBase, "query">;

  constructor(client: Pick<ClientBase, "query">) {
    this.#client = client;
  }

  async resolve(issuer: string, subject: string): Promise<PrincipalId | null> {
    if (!issuer.trim() || !subject.trim() || issuer.length > 2048 || subject.length > 512) return null;
    const rows = (await this.#client.query<{ principal_id: string }>(
      `SELECT principal_id FROM public.platform_principal_oidc_identities
        WHERE issuer = $1 AND subject = $2 AND revoked_at IS NULL
        LIMIT 2`,
      [issuer, subject],
    )).rows;
    if (rows.length > 1) throw new PlatformOidcIdentityIntegrityError();
    const principal = rows[0]?.principal_id;
    return principal ? asPrincipalId(principal) : null;
  }
}
