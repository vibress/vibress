import type { ClientBase } from "pg";
import type { ApplicationId, InstallationId, TenantId } from "@vibress/platform-kernel";

/** Resolves only explicit, active installation/application/tenant bindings. */
export class PlatformInstallationTenantResolver {
  readonly #client: Pick<ClientBase, "query">;

  constructor(client: Pick<ClientBase, "query">) {
    this.#client = client;
  }

  async isTenantBound(installationId: InstallationId, applicationId: ApplicationId, tenantId: TenantId): Promise<boolean> {
    const row = (await this.#client.query<{ allowed: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM public.platform_installation_tenant_bindings
          WHERE installation_id = $1 AND application_id = $2 AND tenant_id = $3 AND revoked_at IS NULL
       ) AS allowed`,
      [installationId, applicationId, tenantId],
    )).rows[0];
    if (!row) throw new Error("installation tenancy lookup returned no result");
    return row.allowed === true;
  }
}
