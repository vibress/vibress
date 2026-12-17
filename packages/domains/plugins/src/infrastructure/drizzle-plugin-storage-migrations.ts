import {
  getDb,
  plugins,
  pluginSchemaMigrations,
  pluginStorageModels,
  pluginPhysicalModels,
} from "@vibress/database";
import { eq, and, desc, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type {
  ApprovedPluginCatalogMigration,
  PluginMigrationStatus,
  PluginStorageMigrationRepository,
  PluginPhysicalMigrationRepository,
  ApprovedPluginPhysicalMigration,
  ApprovedPluginPhysicalModel,
} from "../application/plugin-storage-migrations";
import { PluginStorageMigrationError } from "../application/plugin-storage-migrations";

/**
 * Operator-side ledger writer. Serializes by manifest across replicas,
 * locks the plugin row against activation and commits ledger + model
 * reservations atomically. External modules NEVER receive this transaction.
 */
const FIELD_TYPES: Readonly<Record<ApprovedPluginPhysicalModel["columns"][number]["type"], string>> = {
  text: "text", integer: "integer", boolean: "boolean", timestamptz: "timestamptz",
};

/** Deterministic bounded physical identifier, never raw plugin input. */
function physicalName(manifestId: string, modelKey: string): string {
  const digest = createHash("sha256").update(manifestId + ":" + modelKey).digest("hex");
  return "ext_" + digest.slice(0, 40);
}

export class DrizzlePluginStorageMigrationRepository
  implements PluginStorageMigrationRepository, PluginPhysicalMigrationRepository {
  constructor(
    private readonly db: () => ReturnType<typeof getDb> = getDb,
    private readonly servingRoles: readonly string[] = [],
    private readonly provisioningSchema?: string,
  ) {}

  async applyApproved(input: ApprovedPluginCatalogMigration): Promise<PluginMigrationStatus> {
    return this.apply(input);
  }

  async applyApprovedPhysical(input: ApprovedPluginPhysicalMigration): Promise<PluginMigrationStatus> {
    return this.apply(input, input.models);
  }

  private async apply(
    input: ApprovedPluginCatalogMigration,
    physical?: readonly ApprovedPluginPhysicalModel[],
  ): Promise<PluginMigrationStatus> {
    const table = (name: string) => this.provisioningSchema
      ? sql`${sql.identifier(this.provisioningSchema)}.${sql.identifier(name)}`
      : sql.identifier(name);
    return this.db().transaction(async (tx) => {
      const attestPhysical = async (name: string, model: ApprovedPluginPhysicalModel) => {
        const qualified = this.provisioningSchema ? `${this.provisioningSchema}.${name}` : name;
        const relation = await tx.execute(sql`
          SELECT c.relkind = 'r' AND NOT EXISTS (
            SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE a.grantee = 0
          ) AND NOT EXISTS (
            SELECT 1 FROM pg_attribute b CROSS JOIN LATERAL aclexplode(b.attacl) a
              WHERE b.attrelid = c.oid AND b.attnum > 0 AND NOT b.attisdropped AND a.grantee = 0
          ) AS safe FROM pg_class c WHERE c.oid = to_regclass(${qualified})`);
        if (relation.rows.length === 0) {
          throw new PluginStorageMigrationError("PLUGIN_PHYSICAL_SCHEMA_MISSING", "Physical model table is missing");
        }
        if (relation.rows[0]?.safe !== true) {
          throw new PluginStorageMigrationError("PLUGIN_PHYSICAL_PRIVILEGE_DRIFT", "Physical model is not a private base table");
        }
        const fields = await tx.execute(sql`
          SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS required, a.atthasdef AS "hasDefault"
          FROM pg_attribute a WHERE a.attrelid = to_regclass(${qualified}) AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`);
        const expected = [
          { name: "publication_id", type: "text", required: true, hasDefault: false },
          { name: "id", type: "text", required: true, hasDefault: false },
          { name: "version", type: "integer", required: true, hasDefault: true },
          { name: "created_at", type: "timestamp with time zone", required: true, hasDefault: true },
          { name: "updated_at", type: "timestamp with time zone", required: true, hasDefault: true },
          ...model.columns.map(column => ({ name: column.name,
            type: column.type === "timestamptz" ? "timestamp with time zone" : column.type,
            required: column.required, hasDefault: false,
          })),
        ];
        if (fields.rows.length !== expected.length || expected.some((field, index) => {
          const actual = fields.rows[index];
          return actual?.name !== field.name || actual.type !== field.type ||
            actual.required !== field.required || actual.hasDefault !== field.hasDefault;
        })) {
          throw new PluginStorageMigrationError("PLUGIN_PHYSICAL_SCHEMA_DRIFT", "Physical columns differ from the approved descriptor");
        }
        for (const role of this.servingRoles) {
          const access = await tx.execute(sql`
            SELECT has_schema_privilege(${role}, c.relnamespace, 'USAGE')
              AND NOT has_schema_privilege(${role}, c.relnamespace, 'CREATE')
              AND NOT pg_has_role(${role}::regrole::oid, c.relowner, 'MEMBER')
              AND has_table_privilege(${role}, c.oid, 'SELECT')
              AND has_table_privilege(${role}, c.oid, 'INSERT')
              AND has_table_privilege(${role}, c.oid, 'UPDATE')
              AND has_table_privilege(${role}, c.oid, 'DELETE')
              AND NOT has_table_privilege(${role}, c.oid, 'TRUNCATE, TRIGGER, REFERENCES')
              AND NOT has_any_column_privilege(${role}, c.oid, 'REFERENCES')
              AND NOT has_table_privilege(${role}, c.oid, 'SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION, DELETE WITH GRANT OPTION')
              AS safe FROM pg_class c WHERE c.oid = to_regclass(${qualified})`);
          if (access.rows[0]?.safe !== true) {
            throw new PluginStorageMigrationError("PLUGIN_PHYSICAL_PRIVILEGE_DRIFT", "Effective serving permissions on a physical model differ from its contract");
          }
        }
      };
      // Transaction-scoped PostgreSQL advisory lock is released on COMMIT/ROLLBACK.
      // A stable first key separates this from core/other extension locks.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(
        hashtext('vibress_plugin_catalog_migration'), hashtext(${input.manifestId})
      )`);

      const [plugin] = await tx.select({
        id: plugins.id,
        status: plugins.status,
        version: plugins.version,
      }).from(plugins).where(eq(plugins.manifestId, input.manifestId))
        .for("update").limit(1);

      if (!plugin) {
        throw new PluginStorageMigrationError(
          "PLUGIN_MIGRATION_NOT_INSTALLED", "Plugin must be installed before recording migrations",
        );
      }
      if (plugin.status !== "registered" && plugin.status !== "inactive") {
        throw new PluginStorageMigrationError(
          "PLUGIN_MIGRATION_LIFECYCLE",
          "Stop and deactivate the plugin before recording a schema migration",
        );
      }

      const [prior] = await tx.select().from(pluginSchemaMigrations)
        .where(and(
          eq(pluginSchemaMigrations.pluginId, plugin.id),
          eq(pluginSchemaMigrations.migrationId, input.migrationId),
        )).limit(1);

      if (prior) {
        if (prior.artifactSha256 !== input.artifactSha256 ||
            prior.migrationSha256 !== input.migrationSha256 ||
            prior.packageVersion !== input.packageVersion) {
          throw new PluginStorageMigrationError(
            "PLUGIN_MIGRATION_CHECKSUM_CONFLICT", "An immutable migration was changed",
          );
        }
        const models = await tx.select().from(pluginStorageModels)
          .where(and(
            eq(pluginStorageModels.pluginId, plugin.id),
            eq(pluginStorageModels.migrationId, input.migrationId),
          ));
        const matched = models.length === input.models.length &&
          models.every((model) =>
            input.models.some((candidate) =>
              candidate.key === model.modelKey &&
              candidate.schemaSha256 === model.schemaSha256));
        if (!matched) {
          throw new PluginStorageMigrationError(
            "PLUGIN_MIGRATION_CHECKSUM_CONFLICT", "Applied model descriptor differs",
          );
        }
        if (physical) {
          // Refuse an old catalog-only entry; never silently "repair" it.
          for (const model of physical) {
            const expectedTable = physicalName(input.manifestId, model.key);
            const rows = await tx.select().from(pluginPhysicalModels).where(and(
              eq(pluginPhysicalModels.pluginId, plugin.id),
              eq(pluginPhysicalModels.modelKey, model.key),
            ));
            if (rows.length !== 1 || rows[0]!.tableName !== expectedTable ||
                rows[0]!.schemaSha256 !== model.schemaSha256) {
              throw new PluginStorageMigrationError(
                "PLUGIN_PHYSICAL_SCHEMA_MISSING", "Physical model registration differs",
              );
            }
            await attestPhysical(expectedTable, model);
          }
        }
        return "already_applied";
      }

      // An approved new migration must belong to the installed release.
      // Historical exact replays above remain valid after a version upgrade.
      if (plugin.version !== input.packageVersion) {
        throw new PluginStorageMigrationError(
          "PLUGIN_MIGRATION_VERSION_MISMATCH",
          "Migration package version does not match the installed plugin",
        );
      }

      const [latest] = await tx.select({
        migrationId: pluginSchemaMigrations.migrationId,
      }).from(pluginSchemaMigrations)
        .where(eq(pluginSchemaMigrations.pluginId, plugin.id))
        .orderBy(desc(pluginSchemaMigrations.migrationId)).limit(1);
      if (latest && input.migrationId <= latest.migrationId) {
        throw new PluginStorageMigrationError(
          "PLUGIN_MIGRATION_OUT_OF_ORDER", "Migrations must be forward-only",
        );
      }

      await tx.insert(pluginSchemaMigrations).values({
        pluginId: plugin.id,
        migrationId: input.migrationId,
        packageVersion: input.packageVersion,
        artifactSha256: input.artifactSha256,
        migrationSha256: input.migrationSha256,
      });
      for (const model of input.models) {
        const [existing] = await tx.select({
          key: pluginStorageModels.modelKey,
        }).from(pluginStorageModels).where(and(
          eq(pluginStorageModels.pluginId, plugin.id),
          eq(pluginStorageModels.modelKey, model.key),
        )).limit(1);
        if (existing) {
          throw new PluginStorageMigrationError(
            "PLUGIN_MIGRATION_MODEL_COLLISION",
            "Plugin model key is already owned by another migration",
          );
        }
        await tx.insert(pluginStorageModels).values({
          pluginId: plugin.id,
          modelKey: model.key,
          migrationId: input.migrationId,
          schemaSha256: model.schemaSha256,
        });
      }
      // All DDL and ledger writes share one transaction. Later CREATE TABLE
      // failure rolls back any earlier tables, reservations and the ledger.
      if (physical) {
        for (const model of physical) {
          const tableName = physicalName(input.manifestId, model.key);
          const columnFragments = [
            sql`"publication_id" text NOT NULL REFERENCES ${table("publications")} ("id") ON DELETE CASCADE`,
            sql`"id" text NOT NULL`,
            sql`"version" integer NOT NULL DEFAULT 1 CHECK ("version" > 0)`,
            sql`"created_at" timestamptz NOT NULL DEFAULT now()`,
            sql`"updated_at" timestamptz NOT NULL DEFAULT now()`,
            ...model.columns.map((column) =>
              sql`${sql.identifier(column.name)} ${sql.raw(FIELD_TYPES[column.type])} ${
                column.required ? sql.raw("NOT NULL") : sql.raw("")
              }`),
            sql`PRIMARY KEY ("publication_id", "id")`,
          ];
          // No IF NOT EXISTS: an unregistered table collision fails closed.
          await tx.execute(sql`CREATE TABLE ${table(tableName)} (${
            sql.join(columnFragments, sql`, `)
          })`);
          // Only newly created, empty physical tables are indexed inside this
          // transaction. Upgrades of existing populated tables must install
          // these indexes CONCURRENTLY via the operator maintenance procedure.
          for (const field of model.indexedTextFields ?? []) {
            const indexDigest = createHash("sha256").update(field).digest("hex").slice(0, 12);
            const indexName = `${tableName}_i_${indexDigest}`;
            await tx.execute(sql`CREATE INDEX ${sql.identifier(indexName)}
              ON ${table(tableName)} ("publication_id", ${sql.identifier(field)}, "id")`);
          }
          for (const role of this.servingRoles) {
            await tx.execute(sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table(tableName)} TO ${sql.identifier(role)}`);
          }
          await attestPhysical(tableName, model);
          await tx.insert(pluginPhysicalModels).values({
            pluginId: plugin.id,
            modelKey: model.key,
            tableName,
            schemaSha256: model.schemaSha256,
          });
        }
      }
      return "applied";
    });
  }
}
