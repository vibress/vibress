import { describe, expect, it } from "vitest";
import {
  asApplicationId,
  asInstallationId,
  asPrincipalId,
  asTenantId,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import { verifyTenantScope, type MembershipRecord, type VerifiedScope } from "../scope";
import {
  TenantAsyncEscapeError,
  TenantContextMismatchError,
  TenantRoleSwitchError,
  TenantScopeMutationError,
  TenantScopeSwitchError,
  TenantTransactionError,
  TenantTransactionRollbackOnlyError,
  TenantUnitOfWork,
  type PoolClientLike,
  type QueryResult,
} from "../unit-of-work";

const applicationId = asApplicationId("customer-crm");
const tenantA = asTenantId("tenant-a");
const tenantB = asTenantId("tenant-b");
const principalId = asPrincipalId("principal-1");

const permissions = ["customers.read", "customers.write"];

function scopeFor(tenantId = tenantA, policyVersion = "p1"): VerifiedScope {
  const principal: VerifiedPrincipal = {
    id: principalId,
    kind: "staff",
    applicationId,
    tenantIds: [tenantA, tenantB],
    roles: ["sales"],
    permissions,
  };
  const membership: MembershipRecord = {
    applicationId,
    tenantId,
    principalId,
    active: true,
    roles: ["sales"],
    permissions,
  };
  return verifyTenantScope({
    applicationId,
    tenantId,
    principal,
    membership,
    authorization: { allowed: true, permissions, policyVersion },
  });
}

class FakeClient implements PoolClientLike {
  readonly statements: string[] = [];
  released = false;
  destroyed = false;
  probeFails = false;
  setConfigCalls = 0;
  commitFails = false;
  rollbackFails = false;
  contextReads = 0;
  currentUser = "vibress_platform_runtime";
  sessionUser = "vibress_platform_runtime";
  currentUserIsSuperuser = false;
  currentUserBypassesRls = false;
  sessionUserHasPrivilegedRole = false;
  heldQuery: Promise<void> | null = null;
  private readonly sessionSettings: Record<string, string | null> = {
    "vibress.application_id": null,
    "vibress.installation_id": null,
    "vibress.tenant_id": null,
    "vibress.principal_id": null,
  };
  private readonly transactionSettings: Record<string, string | null> = {
    "vibress.application_id": null,
    "vibress.installation_id": null,
    "vibress.tenant_id": null,
    "vibress.principal_id": null,
  };

  tamperTenantId(tenantId: string): void {
    this.sessionSettings["vibress.tenant_id"] = tenantId;
  }

  tamperInstallationId(installationId: string): void {
    this.sessionSettings["vibress.installation_id"] = installationId;
  }

  tamperScopedTenantId(tenantId: string): void {
    this.transactionSettings["vibress.tenant_id"] = tenantId;
  }

  async query<TRow = unknown>(
    sql: string,
    parameters?: readonly unknown[],
  ): Promise<QueryResult<TRow>> {
    this.statements.push(sql.trim().split("\n")[0]!.trim());
    if (sql.trim() === "BEGIN") {
      return { rows: [], rowCount: 0, command: "BEGIN" };
    }
    if (sql.includes("set_config(")) {
      this.setConfigCalls += 1;
      this.transactionSettings["vibress.application_id"] = String(parameters?.[0] ?? "");
      this.transactionSettings["vibress.installation_id"] = String(parameters?.[1] ?? "");
      this.transactionSettings["vibress.tenant_id"] = String(parameters?.[2] ?? "");
      this.transactionSettings["vibress.principal_id"] = String(parameters?.[3] ?? "");
      return {
        rows: [
          {
            application_id:
              this.transactionSettings["vibress.application_id"] ??
              this.sessionSettings["vibress.application_id"],
            installation_id:
              this.transactionSettings["vibress.installation_id"] ??
              this.sessionSettings["vibress.installation_id"],
            tenant_id:
              this.transactionSettings["vibress.tenant_id"] ??
              this.sessionSettings["vibress.tenant_id"],
            principal_id:
              this.transactionSettings["vibress.principal_id"] ??
              this.sessionSettings["vibress.principal_id"],
          } as TRow,
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("current_setting(")) {
      this.contextReads += 1;
      if (this.probeFails && this.contextReads > 1) {
        throw new Error("current transaction is aborted");
      }
      return {
        rows: [
          {
            application_id:
              this.transactionSettings["vibress.application_id"] ??
              this.sessionSettings["vibress.application_id"],
            installation_id:
              this.transactionSettings["vibress.installation_id"] ??
              this.sessionSettings["vibress.installation_id"],
            tenant_id:
              this.transactionSettings["vibress.tenant_id"] ??
              this.sessionSettings["vibress.tenant_id"],
            principal_id:
              this.transactionSettings["vibress.principal_id"] ??
              this.sessionSettings["vibress.principal_id"],
            current_user: this.currentUser,
            session_user: this.sessionUser,
            current_user_is_superuser: this.currentUserIsSuperuser,
            current_user_bypasses_rls: this.currentUserBypassesRls,
            session_user_has_privileged_role: this.sessionUserHasPrivilegedRole,
          } as TRow,
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("current_user AS current_user")) {
      if (this.probeFails) {
        throw new Error("current transaction is aborted");
      }
      return {
        rows: [
          {
            current_user: this.currentUser,
            session_user: this.sessionUser,
          } as TRow,
        ],
        rowCount: 1,
      };
    }
    if (sql.trim() === "HOLD") {
      await this.heldQuery;
      return { rows: [], rowCount: 0 };
    }
    if (sql.trim() === "ROLLBACK" && this.rollbackFails) {
      throw new Error("connection lost during rollback");
    }
    if (sql.trim() === "ROLLBACK") {
      this.clearTransactionSettings();
      return { rows: [], rowCount: 0, command: "ROLLBACK" };
    }
    if (sql.trim() === "COMMIT") {
      if (this.commitFails) {
        throw new Error("connection lost during commit");
      }
      this.clearTransactionSettings();
      return { rows: [], rowCount: 0, command: "COMMIT" };
    }
    return { rows: [], rowCount: 0 };
  }

  private clearTransactionSettings(): void {
    for (const key of Object.keys(this.transactionSettings)) {
      this.transactionSettings[key] = null;
    }
  }

  release(destroy = false): void {
    this.released = true;
    this.destroyed = destroy;
  }
}

class FakePool {
  readonly client = new FakeClient();
  connections = 0;

  async connect(): Promise<PoolClientLike> {
    this.connections += 1;
    return this.client;
  }
}

describe("TenantUnitOfWork", () => {
  it("sets transaction-local context on the exact connection and commits", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    const scope = scopeFor();

    const result = await uow.run(scope, async (tx) => {
      expect(tx.scope).toBe(scope);
      await tx.query("SELECT * FROM platform_crm_customers");
      return "ok";
    });

    expect(result).toBe("ok");
    expect(pool.client.statements).toEqual([
      "BEGIN",
      "SELECT",
      "SELECT",
      "SELECT * FROM platform_crm_customers",
      "SELECT",
      "COMMIT",
    ]);
    expect(pool.client.released).toBe(true);
    expect(pool.client.destroyed).toBe(false);
  });

  it("reuses the parent transaction for an identical nested scope", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    const scope = scopeFor();

    await uow.run(scope, async (tx) => {
      await tx.query("SELECT 1");
      await uow.run(scope, async (nested) => {
        expect(nested.scope).toBe(scope);
        await nested.query("SELECT 2");
      });
    });

    expect(pool.connections).toBe(1);
    expect(pool.client.statements.filter((s) => s === "BEGIN")).toHaveLength(1);
    expect(pool.client.statements.filter((s) => s === "COMMIT")).toHaveLength(1);
  });

  it("rejects a nested tenant switch and keeps the outer transaction rollback-only", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);

    await expect(
      uow.run(scopeFor(), async (tx) => {
        await tx.query("SELECT 1");
        await uow.run(scopeFor(tenantB), async () => undefined);
      }),
    ).rejects.toThrow(TenantScopeSwitchError);

    expect(pool.client.statements).toContain("ROLLBACK");
    expect(pool.client.statements).not.toContain("COMMIT");
  });

  it("cannot commit when a caught nested failure occurred", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    const scope = scopeFor();

    await expect(
      uow.run(scope, async (tx) => {
        try {
          await uow.run(scope, async () => {
            throw new Error("inner action failed");
          });
        } catch {
          // Swallowing the error must not allow a partial commit.
        }
        await tx.query("SELECT 1");
      }),
    ).rejects.toThrow(TenantTransactionRollbackOnlyError);

    expect(pool.client.statements).toContain("ROLLBACK");
    expect(pool.client.statements).not.toContain("COMMIT");
  });

  it("detects an aborted transaction when the callback swallows the SQL error", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    pool.client.probeFails = true;

    await expect(
      uow.run(scopeFor(), async (tx) => {
        try {
          await tx.query("INSERT INTO platform_crm_customers VALUES ('x')");
        } catch {
          // Simulates a swallowed PostgreSQL error.
        }
      }),
    ).rejects.toThrow(TenantTransactionRollbackOnlyError);

    expect(pool.client.statements).toContain("ROLLBACK");
    expect(pool.client.statements).not.toContain("COMMIT");
    expect(pool.client.destroyed).toBe(true);
  });

  it("rejects scoped attempts to mutate the database tenant context", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);

    await expect(
      uow.run(scopeFor(), async (tx) => {
        await tx.query("SELECT set_config('vibress.tenant_id', 'tenant-b', true)");
      }),
    ).rejects.toThrow(TenantScopeMutationError);

    expect(pool.client.statements).toContain("ROLLBACK");
  });

  it("detects schema-qualified and comment-obfuscated scope mutations and marks rollback-only", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);

    await expect(
      uow.run(scopeFor(), async (tx) => {
        await tx.query(
          "SELECT /* comment */ pg_catalog.set_config('vibress.tenant_id', 'tenant-b', true)",
        );
      }),
    ).rejects.toThrow(TenantScopeMutationError);

    expect(pool.client.statements).toContain("ROLLBACK");

    // Also assert that if an attacker catches TenantScopeMutationError, commit is denied
    await expect(
      uow.run(scopeFor(), async (tx) => {
        try {
          await tx.query(
            "SET LOCAL /* evasion */ \"vibress.tenant_id\" = 'malicious'",
          );
        } catch {
          // Swallowed attempt
        }
      }),
    ).rejects.toThrow(TenantTransactionRollbackOnlyError);

    expect(pool.client.statements).toContain("ROLLBACK");
  });

  it("does not let comment markers inside strings hide a later scope mutation", async () => {
    const statements = [
      "SELECT '--'; SELECT pg_catalog.set_config('vibress.tenant_id', 'tenant-b', true)",
      "SELECT '/*'; SELECT pg_catalog.set_config('vibress.tenant_id', 'tenant-b', true)",
      'SET LOCAL U&"vibress"."tenant_id" = \'tenant-b\'',
    ];

    for (const sql of statements) {
      const pool = new FakePool();
      const uow = new TenantUnitOfWork(pool);
      await expect(
        uow.run(scopeFor(), async (tx) => {
          await tx.query(sql);
        }),
      ).rejects.toThrow(TenantScopeMutationError);
      expect(pool.client.statements).not.toContain(sql);
    }
  });

  it("recognizes Unicode dollar-quote tags before scanning active SQL", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    const sql =
      "SELECT $π$ /* $π$; SELECT pg_catalog.set_config('vibress.tenant_id', 'tenant-b', true); /* ignored */";

    await expect(
      uow.run(scopeFor(), async (tx) => {
        await tx.query(sql);
      }),
    ).rejects.toThrow(TenantScopeMutationError);
    expect(pool.client.statements).not.toContain(sql);
  });

  it("ends PostgreSQL line comments on a bare carriage return", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    const sql =
      "SELECT 1 -- comment\r; SELECT pg_catalog.set_config('vibress.tenant_id', 'tenant-b', true)";

    await expect(
      uow.run(scopeFor(), async (tx) => {
        await tx.query(sql);
      }),
    ).rejects.toThrow(TenantScopeMutationError);
    expect(pool.client.statements).not.toContain(sql);
  });

  it("does not treat dollar-tag suffixes inside Unicode identifiers as quote delimiters", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    const sql =
      "SELECT 1 AS π$tag$; SELECT pg_catalog.set_config('vibress.tenant_id', 'tenant-b', true)";

    await expect(
      uow.run(scopeFor(), async (tx) => {
        await tx.query(sql);
      }),
    ).rejects.toThrow(TenantScopeMutationError);
    expect(pool.client.statements).not.toContain(sql);
  });

  it("rejects parameterized set_config calls before they can change scoped context", async () => {
    for (const sql of [
      "SELECT pg_catalog.set_config($1, $2, true)",
      'SELECT "pg_catalog" . "set_config"($1, $2, true)',
      'SELECT pg_catalog.U&"set\\005fconfig"($1, $2, true)',
      'SELECT pg_catalog.U&"set!005fconfig" UESCAPE \'!\'($1, $2, true)',
      'SET LOCAL U&"vibress!002e!0074enant_id" UESCAPE \'!\' = \'tenant-b\'',
    ]) {
      const pool = new FakePool();
      const uow = new TenantUnitOfWork(pool);
      await expect(
        uow.run(scopeFor(), async (tx) => {
          await tx.query(sql, ["vibress.tenant_id", "tenant-b"]);
        }),
      ).rejects.toThrow(TenantScopeMutationError);
      expect(pool.client.statements).not.toContain(sql);
    }
  });

  it("rejects transaction control and procedural SQL before execution", async () => {
    const statements = [
      "COMMIT",
      "ROLLBACK TO SAVEPOINT caller",
      "SAVEPOINT caller",
      "START TRANSACTION",
      "PREPARE caller AS SELECT 1",
      "DO $$ BEGIN PERFORM pg_catalog.set_config('vibress.tenant_id', 'tenant-b', true); END $$",
      "CALL public.change_tenant_context('tenant-b')",
      "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
      "SET default_transaction_read_only = on",
      "SET default_transaction_isolation = 'repeatable read'",
      "SET SESSION search_path = public",
      "SET search_path = public",
      "SET LOCAL search_path = public",
      "RESET search_path",
      "UPDATE pg_catalog.pg_settings SET setting = 'public' WHERE name = 'search_path'",
      "UPDATE current_db.pg_catalog.pg_settings SET setting = 'public' WHERE name = 'search_path'",
      'UPDATE "db.with.dot".pg_catalog.pg_settings SET setting = \'public\' WHERE name = \'search_path\'',
      'UPDATE "pg_catalog"."pg_settings" SET setting = \'public\' WHERE name = \'search_path\'',
      "INSERT INTO pg_catalog.pg_settings (name, setting) VALUES ('search_path', 'public')",
      "DELETE FROM pg_catalog.pg_settings WHERE name = 'search_path'",
      "MERGE INTO ONLY pg_catalog.pg_settings AS target USING (SELECT 'search_path' AS name) AS source ON target.name = source.name WHEN MATCHED THEN UPDATE SET setting = 'public'",
      "WITH chosen AS (SELECT 1) UPDATE pg_catalog.pg_settings SET setting = 'public' WHERE name = 'search_path'",
      "WITH chosen AS (SELECT 'search_path' AS name) INSERT INTO pg_catalog.pg_settings (name, setting) SELECT name, 'public' FROM chosen",
      "WITH chosen AS (SELECT 'search_path' AS name) DELETE FROM pg_catalog.pg_settings USING chosen WHERE pg_settings.name = chosen.name",
      "WITH chosen AS (SELECT 'search_path' AS name) MERGE INTO pg_catalog.pg_settings AS target USING chosen ON target.name = chosen.name WHEN MATCHED THEN UPDATE SET setting = 'public'",
    ];

    for (const sql of statements) {
      const pool = new FakePool();
      const uow = new TenantUnitOfWork(pool);
      await expect(
        uow.run(scopeFor(), async (tx) => {
          await tx.query(sql);
        }),
      ).rejects.toThrow(TenantTransactionError);
      expect(pool.client.statements).not.toContain(sql);
      expect(pool.client.statements).not.toContain("COMMIT");
    }
  });

  it("does not mistake a quoted table name suffix for pg_catalog.pg_settings", async () => {
    const statements = [
      'UPDATE some_schema."reports.pg_settings" SET name = \'unchanged\'',
      'UPDATE "reports.pg_catalog".pg_settings SET name = \'unchanged\'',
    ];
    for (const sql of statements) {
      const pool = new FakePool();
      const uow = new TenantUnitOfWork(pool);
      await uow.run(scopeFor(), async (tx) => {
        await tx.query(sql);
      });
      expect(pool.client.statements).toContain(sql);
      expect(pool.client.statements).toContain("COMMIT");
    }
  });

  it("allows only transaction-local lock_timeout for scoped query work", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);

    await uow.run(scopeFor(), async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '250ms'");
    });

    expect(pool.client.statements).toContain("SET LOCAL lock_timeout = '250ms'");
    expect(pool.client.statements).toContain("COMMIT");
  });

  it("does not mistake string contents for session-setting statements", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    const sql =
      'SELECT \'update\' AS "update", \'pg_settings\' AS "pg_settings"';

    await uow.run(scopeFor(), async (tx) => {
      await tx.query(sql);
    });

    expect(pool.client.statements).toContain(sql);
    expect(pool.client.statements).toContain("COMMIT");
  });

  it("rejects changed tenant GUCs at the commit boundary and destroys the connection", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);

    await expect(
      uow.run(scopeFor(), async () => {
        pool.client.tamperScopedTenantId("tenant-b");
      }),
    ).rejects.toThrow(TenantContextMismatchError);

    expect(pool.client.statements).not.toContain("COMMIT");
    expect(pool.client.statements).toContain("ROLLBACK");
    expect(pool.client.destroyed).toBe(true);
  });

  it("accepts safe Unicode escaped identifiers including supplementary code points", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);

    await uow.run(scopeFor(), async (tx) => {
      await tx.query('SELECT U&"safe\\D83D\\DE00"');
      await tx.query('SELECT U&"safe!005fname" UESCAPE \'!\'');
    });

    expect(pool.client.statements).toContain('SELECT U&"safe\\D83D\\DE00"');
    expect(pool.client.statements).toContain('SELECT U&"safe!005fname" UESCAPE \'!\'');
  });

  it("always releases the connection", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    await expect(
      uow.run(scopeFor(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(pool.client.released).toBe(true);
    expect(pool.client.destroyed).toBe(false);
    expect(pool.client.statements).toContain("ROLLBACK");
  });

  it("rejects statements that switch or reset the database role", async () => {
    const attempts = [
      "SET ROLE platform_admin",
      "SET LOCAL ROLE platform_admin",
      "SET SESSION AUTHORIZATION platform_admin",
      "SET LOCAL SESSION AUTHORIZATION platform_admin",
      "SET SESSION SESSION AUTHORIZATION platform_admin",
      'SET LOCAL "role" = \'platform_admin\'',
      'SET LOCAL U&"r\\006fle" = \'platform_admin\'',
      'RESET "role"',
      'SET LOCAL "session_authorization" = \'platform_admin\'',
      "RESET ROLE",
      "RESET SESSION AUTHORIZATION",
      "SELECT set_config('role', 'platform_admin', false)",
      "SELECT pg_catalog.set_config('session_authorization', 'platform_admin', false)",
      "SET LOCAL /* evasion */ ROLE platform_admin",
    ];

    for (const sql of attempts) {
      const pool = new FakePool();
      const uow = new TenantUnitOfWork(pool);
      await expect(
        uow.run(scopeFor(), async (tx) => {
          await tx.query(sql);
        }),
      ).rejects.toThrow(TenantRoleSwitchError);
      expect(pool.client.statements).toContain("ROLLBACK");
      expect(pool.client.statements).not.toContain("COMMIT");
    }

    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    await expect(
      uow.run(scopeFor(), async (tx) => {
        try {
          await tx.query('SET LOCAL "role" = \'platform_admin\'');
        } catch {
          // A caller cannot hide a rejected authority mutation.
        }
      }),
    ).rejects.toThrow(TenantTransactionRollbackOnlyError);
    expect(pool.client.statements).not.toContain(
      'SET LOCAL "role" = \'platform_admin\'',
    );
  });

  it("detects a role change that evaded SQL inspection and destroys the connection", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);

    await expect(
      uow.run(scopeFor(), async (tx) => {
        pool.client.currentUser = "platform_admin";
        await tx.query("SELECT 1");
      }),
    ).rejects.toThrow(TenantRoleSwitchError);

    expect(pool.client.statements).toContain("ROLLBACK");
    expect(pool.client.statements).not.toContain("COMMIT");
    // Role changes survive ROLLBACK, so the connection must not be pooled.
    expect(pool.client.destroyed).toBe(true);
  });

  it("rejects pooled connections with an unexpected or privileged database role", async () => {
    const invalidRoleStates = [
      { currentUser: "vibress_other", sessionUser: "vibress_platform_runtime" },
      { currentUser: "vibress_other", sessionUser: "vibress_other" },
      { currentUserIsSuperuser: true },
      { currentUserBypassesRls: true },
      { sessionUserHasPrivilegedRole: true },
    ];

    for (const roleState of invalidRoleStates) {
      const pool = new FakePool();
      Object.assign(pool.client, roleState);
      const uow = new TenantUnitOfWork(pool, {
        expectedDatabaseRole: "vibress_platform_runtime",
      });
      await expect(
        uow.run(scopeFor(), async () => "should not run"),
      ).rejects.toThrow(TenantRoleSwitchError);
      expect(pool.client.statements).not.toContain("COMMIT");
      expect(pool.client.destroyed).toBe(true);
    }
  });

  it("destroys a connection carrying a pre-existing session tenant context", async () => {
    const pool = new FakePool();
    pool.client.tamperTenantId("tenant-b");
    const uow = new TenantUnitOfWork(pool, {
      expectedDatabaseRole: "vibress_platform_runtime",
    });

    await expect(uow.run(scopeFor(), async () => "should not run")).rejects.toThrow(
      TenantContextMismatchError,
    );

    expect(pool.client.setConfigCalls).toBe(0);
    expect(pool.client.statements).not.toContain("COMMIT");
    expect(pool.client.destroyed).toBe(true);
  });

  it("sets and verifies installation identity in transaction-local context", async () => {
    const pool = new FakePool();
    const installationId = asInstallationId("installation-a");
    const uow = new TenantUnitOfWork(pool, {
      expectedDatabaseRole: "vibress_platform_runtime",
      installationId,
    });

    await expect(
      uow.run(scopeFor(), async () => "committed"),
    ).resolves.toBe("committed");
    expect(pool.client.setConfigCalls).toBe(1);
    expect(pool.client.statements).toContain("COMMIT");
  });

  it("rejects a pre-existing session installation context", async () => {
    const pool = new FakePool();
    pool.client.tamperInstallationId("installation-b");
    const uow = new TenantUnitOfWork(pool, {
      expectedDatabaseRole: "vibress_platform_runtime",
      installationId: asInstallationId("installation-a"),
    });

    await expect(uow.run(scopeFor(), async () => "should not run")).rejects.toThrow(
      TenantContextMismatchError,
    );
    expect(pool.client.setConfigCalls).toBe(0);
    expect(pool.client.destroyed).toBe(true);
  });

  it("requires the expected runtime role option in production", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => new TenantUnitOfWork(new FakePool())).toThrow(
        "expectedDatabaseRole is required for production scoped transactions",
      );
      expect(
        () =>
          new TenantUnitOfWork(new FakePool(), {
            expectedDatabaseRole: "vibress_platform_runtime",
          }),
      ).not.toThrow();
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("fails closed when unawaited work is still in flight at settlement", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    let releaseHold!: () => void;
    pool.client.heldQuery = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });

    let escaped: Promise<unknown> | undefined;
    await expect(
      uow.run(scopeFor(), async (tx) => {
        escaped = tx.query("HOLD");
      }),
    ).rejects.toThrow(TenantAsyncEscapeError);

    expect(pool.client.statements).not.toContain("ROLLBACK");
    expect(pool.client.statements).not.toContain("COMMIT");
    expect(pool.client.released).toBe(true);
    expect(pool.client.destroyed).toBe(true);

    releaseHold();
    await escaped;
  });

  it("rejects scoped queries after the unit of work settled", async () => {
    const pool = new FakePool();
    const uow = new TenantUnitOfWork(pool);
    let late!: () => Promise<unknown>;

    await uow.run(scopeFor(), async (tx) => {
      late = () => tx.query("SELECT 1");
    });

    await expect(late()).rejects.toThrow(TenantAsyncEscapeError);
    expect(pool.client.statements.filter((s) => s === "SELECT 1")).toHaveLength(
      0,
    );
    expect(pool.client.destroyed).toBe(false);
  });

  it("destroys the connection when ROLLBACK fails", async () => {
    const pool = new FakePool();
    pool.client.rollbackFails = true;
    const uow = new TenantUnitOfWork(pool);

    await expect(
      uow.run(scopeFor(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(pool.client.released).toBe(true);
    expect(pool.client.destroyed).toBe(true);
  });

  it("destroys the connection when COMMIT fails", async () => {
    const pool = new FakePool();
    pool.client.commitFails = true;
    const uow = new TenantUnitOfWork(pool);

    await expect(uow.run(scopeFor(), async () => "ok")).rejects.toThrow(
      "connection lost during commit",
    );

    expect(pool.client.released).toBe(true);
    expect(pool.client.destroyed).toBe(true);
  });
});
