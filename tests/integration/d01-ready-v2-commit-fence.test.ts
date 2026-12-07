import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  NonRewindableIamAuthority,
  type RecoveryAuthorityObjectStore,
} from "@vibress/security";
import {
  PlatformInstallationTenantResolver,
  PlatformMembershipResolver,
  PlatformOidcPrincipalResolver,
  PostgresApplicationRegistryStore,
  PostgresReadyV2AuthorityFence,
  provisionPlatformMembershipReaderRole,
} from "@vibress/database";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import {
  PolicyEngine,
  ReadyV2AuthorityDeniedError,
  TenantUnitOfWork,
  resolveVerifiedScope,
} from "@vibress/tenancy";
import {
  createReferenceApplication,
  REFERENCE_APPLICATION_ID,
} from "../../apps/platform-reference/src/application";
import { createReferenceServer } from "../../apps/platform-reference/src/server";
import { ReferenceTokenDirectory } from "../../apps/platform-reference/src/token-directory";

function sha256(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

class InMemoryCasStore implements RecoveryAuthorityObjectStore {
  readonly #objects = new Map<string, { body: Buffer; etag: string }>();

  async readConditionalObject(key: string, maxBytes: number) {
    const entry = this.#objects.get(key);
    if (!entry) return null;
    if (entry.body.length > maxBytes) throw new Error("exceeds maxBytes");
    return { body: Buffer.from(entry.body), etag: entry.etag };
  }

  async putConditionalObject(
    input: { key: string; body: Buffer },
    expectedEtag: string | null,
  ) {
    const existing = this.#objects.get(input.key);
    if (expectedEtag === null) {
      if (existing) throw new Error("CAS_PRECONDITION_FAILED: exists");
    } else if (!existing || existing.etag !== expectedEtag) {
      throw new Error("CAS_PRECONDITION_FAILED: etag mismatch");
    }
    const etag = sha256(input.body);
    this.#objects.set(input.key, { body: Buffer.from(input.body), etag });
    return { etag };
  }

  async readVersionedObjectHistory() {
    return [];
  }

  async listVersionedObjectKeys(prefix: string) {
    return [...this.#objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

function buildRoleUrl(baseUrl: string, user: string, password: string): string {
  const url = new URL(baseUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

describe("D-01 generic READY V2 fence, commit-boundary revalidation, and 0077 PITR protection", () => {
  const app = createReferenceApplication();
  const appId = asApplicationId(REFERENCE_APPLICATION_ID);
  const installId = asInstallationId(`install-d01-${randomUUID()}`);
  const tenantId = asTenantId(`tenant-d01-${randomUUID()}`);
  const unboundTenantId = asTenantId(`tenant-unbound-${randomUUID()}`);
  const principalId = asPrincipalId(`d01_user_${randomUUID().slice(0, 8)}`);
  const oidcSubject = `sub-d01-${randomUUID()}`;
  const runtimeRole = `vibress_d01_rt_${randomUUID().slice(0, 8)}`;
  const readerRole = `vibress_d01_rd_${randomUUID().slice(0, 8)}`;
  const rolePassword = `pw-${randomUUID()}`;

  let ownerPool: Pool;
  let runtimePool: Pool;
  let readerPool: Pool;
  let casStore: InMemoryCasStore;
  let iamAuthority: NonRewindableIamAuthority;
  let fence: PostgresReadyV2AuthorityFence;

  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    ownerPool = new Pool({ connectionString: dbUrl, max: 4 });

    // Provision least-privilege non-owner runtime & membership-reader roles
    await ownerPool.query(
      `CREATE ROLE ${runtimeRole} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await ownerPool.query(`GRANT USAGE ON SCHEMA public TO ${runtimeRole}`);
    await ownerPool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.platform_crm_customers TO ${runtimeRole}`,
    );
    await ownerPool.query(
      `REVOKE ALL ON TABLE public.platform_memberships, public.platform_membership_events, public.platform_oidc_operation_approvals FROM ${runtimeRole}`,
    );

    const client = await ownerPool.connect();
    try {
      await provisionPlatformMembershipReaderRole(client, {
        roleName: readerRole,
        password: rolePassword,
      });
      await client.query(
        `GRANT SELECT (application_id, tenant_id, principal_id, active, roles, permissions, membership_version, authority_epoch) ON TABLE public.platform_memberships TO ${readerRole}`,
      );
      await client.query(
        `GRANT SELECT ON TABLE public.platform_installation_tenant_bindings TO ${readerRole}`,
      );
      await client.query(
        `GRANT SELECT ON TABLE public.platform_principal_oidc_identities TO ${readerRole}`,
      );
    } finally {
      client.release();
    }

    runtimePool = new Pool({
      connectionString: buildRoleUrl(dbUrl, runtimeRole, rolePassword),
      max: 4,
    });
    readerPool = new Pool({
      connectionString: buildRoleUrl(dbUrl, readerRole, rolePassword),
      max: 4,
    });

    // Seed application, installation, tenants, binding, OIDC link, and membership
    const registryStore = new PostgresApplicationRegistryStore(ownerPool);
    await registryStore.sync(app, { actor: "d01-test-owner", allowUpdate: true });
    await ownerPool.query(
      `INSERT INTO public.platform_installations (id, application_id, environment, artifact_digest)
       VALUES ($1, $2, 'test', $3) ON CONFLICT (id) DO NOTHING`,
      [installId, appId, sha256("d01-artifact")],
    );
    await ownerPool.query(
      `INSERT INTO public.platform_tenants (id, application_id, name)
       VALUES ($1, $2, 'D01 Tenant'), ($3, $2, 'Unbound Tenant') ON CONFLICT (id) DO NOTHING`,
      [tenantId, appId, unboundTenantId],
    );
    await ownerPool.query(
      `INSERT INTO public.platform_installation_tenant_bindings
         (installation_id, application_id, tenant_id, authorization_reference)
       VALUES ($1, $2, $3, 'D01-BIND-1')`,
      [installId, appId, tenantId],
    );
    await ownerPool.query(
      `INSERT INTO public.platform_memberships
         (application_id, tenant_id, principal_id, active, roles, permissions)
       VALUES ($1, $2, $3, true, $4, $5)`,
      [
        appId,
        tenantId,
        principalId,
        ["crm_admin"],
        ["crm.customers.read", "crm.customers.create"],
      ],
    );
    await ownerPool.query(
      `INSERT INTO public.platform_principal_oidc_identities
         (issuer, subject, principal_id, authorization_reference)
       VALUES ('https://idp.example.com/realms/vibress', $2, $1, 'D01-OIDC-1')`,
      [principalId, oidcSubject],
    );

    casStore = new InMemoryCasStore();
    iamAuthority = new NonRewindableIamAuthority({
      store: casStore,
      applicationId: appId,
      installationId: installId,
    });
    await iamAuthority.initializeIfAbsent(1);
    await iamAuthority.bindInstallationTenant({
      tenantId,
      authorizationReference: "D01-BIND-1",
    });
    await iamAuthority.linkOidcIdentity({
      issuer: "https://idp.example.com/realms/vibress",
      subject: oidcSubject,
      principalId,
      authorizationReference: "D01-OIDC-1",
    });
    await iamAuthority.upsertMembership({
      tenantId,
      principalId,
      roles: ["crm_admin"],
      permissions: ["crm.customers.read", "crm.customers.create"],
      membershipVersion: 1,
    });

    fence = new PostgresReadyV2AuthorityFence({
      iamAuthority,
      membershipReader: readerPool,
    });
  });

  afterAll(async () => {
    await runtimePool?.end();
    await readerPool?.end();
    if (ownerPool) {
      await ownerPool.query(`DELETE FROM public.platform_crm_customers WHERE tenant_id IN ($1, $2)`, [
        tenantId,
        unboundTenantId,
      ]);
      await ownerPool.query(`DELETE FROM public.platform_memberships WHERE principal_id = $1`, [
        principalId,
      ]);
      await ownerPool.query(`DROP OWNED BY ${runtimeRole}`);
      await ownerPool.query(`DROP ROLE IF EXISTS ${runtimeRole}`);
      await ownerPool.query(`DROP OWNED BY ${readerRole}`);
      await ownerPool.query(`DROP ROLE IF EXISTS ${readerRole}`);
      await ownerPool.end();
    }
  });

  it("permits authorized READY V2 requests and denies unbound installation-tenant scope", async () => {
    const unitOfWork = new TenantUnitOfWork(runtimePool, {
      installationId: installId,
      readyV2Fence: fence,
      commitBoundaryValidator: fence,
    });
    const tokens = ReferenceTokenDirectory.fromJson(
      appId,
      JSON.stringify({
        "tok-d01-alice": {
          id: principalId,
          kind: "staff",
          tenantIds: [tenantId, unboundTenantId],
          roles: ["crm_admin"],
          permissions: ["crm.customers.read", "crm.customers.create"],
        },
      }),
    );
    const server = await createReferenceServer({
      application: app,
      membershipResolver: new PlatformMembershipResolver(readerPool),
      unitOfWork,
      tokens,
      installationId: installId,
      policy: new PolicyEngine([
        { id: "allow-crm", action: "crm.customers.*", effect: "allow" },
      ]),
      policyVersion: "2026-12-06",
      installationTenantAuthority: new PlatformInstallationTenantResolver(readerPool),
      readyV2Fence: fence,
    });

    try {
      const ok = await server.app.inject({
        method: "POST",
        url: "/crm/customers",
        headers: {
          authorization: "Bearer tok-d01-alice",
          "x-tenant-id": tenantId,
        },
        payload: { name: "Acme D01", email: "d01@acme.test" },
      });
      expect(ok.statusCode).toBe(200);

      // Unbound tenant is denied fail-closed
      const denied = await server.app.inject({
        method: "POST",
        url: "/crm/customers",
        headers: {
          authorization: "Bearer tok-d01-alice",
          "x-tenant-id": unboundTenantId,
        },
        payload: { name: "Blocked", email: "blocked@acme.test" },
      });
      expect(denied.statusCode).toBe(403);
    } finally {
      await server.app.close();
    }
  });

  it("rolls back and destroys connection when membership is revoked mid-transaction before COMMIT", async () => {
    const uow = new TenantUnitOfWork(runtimePool, {
      installationId: installId,
      readyV2Fence: fence,
      commitBoundaryValidator: fence,
    });
    const membershipResolver = new PlatformMembershipResolver(readerPool);
    const principal: VerifiedPrincipal = {
      id: principalId,
      kind: "staff",
      applicationId: appId,
      tenantIds: [tenantId],
      roles: ["crm_admin"],
      permissions: ["crm.customers.read", "crm.customers.create"],
    };
    const scope = await resolveVerifiedScope(membershipResolver, {
      applicationId: appId,
      tenantId,
      principal,
      policyVersion: "2026-12-06",
    });

    const victimCustomerId = `cust-race-${randomUUID()}`;
    await expect(
      uow.run(scope, async (tx) => {
        await tx.query(
          `INSERT INTO public.platform_crm_customers (id, application_id, tenant_id, name, email)
           VALUES ($1, $2, $3, 'Race Victim', 'race@acme.test')`,
          [victimCustomerId, appId, tenantId],
        );
        // Simulate concurrent revocation before COMMIT
        await ownerPool.query(
          `UPDATE public.platform_memberships
              SET active = false
            WHERE application_id = $1 AND tenant_id = $2 AND principal_id = $3`,
          [appId, tenantId, principalId],
        );
        await iamAuthority.revokeMembership({ tenantId, principalId });
      }),
    ).rejects.toThrow(ReadyV2AuthorityDeniedError);

    // Verify zero uncommitted data leaked
    const persisted = await ownerPool.query(
      `SELECT id FROM public.platform_crm_customers WHERE id = $1`,
      [victimCustomerId],
    );
    expect(persisted.rowCount).toBe(0);

    // Verify 0077 PITR protection: even if PG is rewound back to active=true, version=1,
    // external NonRewindableIamAuthority still denies!
    await ownerPool.query(
      `UPDATE public.platform_memberships
          SET active = true, membership_version = 1
        WHERE application_id = $1 AND tenant_id = $2 AND principal_id = $3`,
      [appId, tenantId, principalId],
    );
    await expect(
      fence.assertReadyV2({
        principalId,
        applicationId: appId,
        installationId: installId,
        tenantId,
        oidcIssuer: "https://idp.example.com/realms/vibress",
        oidcSubject,
      }),
    ).rejects.toThrow(/revoked in non-rewindable authority/);
  });

  it("enforces 0077 least-privilege revocations and immutable membership event audit", async () => {
    await expect(
      runtimePool.query(`SELECT * FROM public.platform_membership_events LIMIT 1`),
    ).rejects.toThrow(/permission denied/);
    await expect(
      runtimePool.query(`SELECT * FROM public.platform_oidc_operation_approvals LIMIT 1`),
    ).rejects.toThrow(/permission denied/);

    // Even owner cannot DELETE or UPDATE immutable platform_membership_events
    const events = await ownerPool.query<{ id: string }>(
      `SELECT id FROM public.platform_membership_events WHERE principal_id = $1 LIMIT 1`,
      [principalId],
    );
    expect(events.rowCount).toBeGreaterThan(0);
    await expect(
      ownerPool.query(`DELETE FROM public.platform_membership_events WHERE id = $1`, [
        events.rows[0]!.id,
      ]),
    ).rejects.toThrow(/append-only/);
  });
});
