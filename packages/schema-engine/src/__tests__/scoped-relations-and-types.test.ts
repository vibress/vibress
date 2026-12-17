import { describe, expect, it } from "vitest";
import { asApplicationId, asInstallationId } from "@vibress/platform-kernel";
import {
  compileResourceSchema,
  parseResourceDefinition,
  ResourceSchemaError,
  type ResourceDefinition,
} from "../schema";
import {
  createSchemaManifest,
  parseSchemaManifest,
  planSchemaChanges,
} from "../planning";
import {
  compileExperimentalPhysicalContract,
  compileProvisioningContract,
  compileProvisioningTransition,
  provisioningProfileFor,
  PROVISIONING_PROFILE_V2,
} from "../physical-contract";
import { renderTrustedAdditiveColumn } from "../operator-contract";

const scope = {
  applicationId: asApplicationId("crm-relations"),
  installationId: asInstallationId("inst-relations"),
};

function makeResource(
  id: string,
  ownership: "tenant" | "application",
  fields: ResourceDefinition["fields"],
  extra?: Partial<ResourceDefinition>,
): ResourceDefinition {
  return { ...scope, id, ownership, fields, ...extra };
}

describe("M03-E02/E06/E08 extended types (jsonb, uuid, integer, numeric) and scoped relations", () => {
  it("maps jsonb, uuid, integer, and numeric fields in planning and physical contracts", () => {
    const ir = compileResourceSchema([
      makeResource("ledger_entries", "tenant", [
        { id: "code", type: "text", required: true },
        { id: "external_id", type: "uuid", required: true },
        { id: "sequence_no", type: "integer", required: true },
        { id: "amount", type: "numeric", precision: 14, scale: 4, required: true },
        { id: "metadata", type: "jsonb", maxBytes: 4096, maxDepth: 8, maxKeys: 128, required: false },
      ], {
        uniques: [["external_id"]],
        indexes: [["sequence_no", "amount"]],
      }),
    ], scope);

    const manifest = createSchemaManifest(ir);
    expect(provisioningProfileFor(manifest)).toBe(PROVISIONING_PROFILE_V2);
    expect(parseSchemaManifest(JSON.parse(JSON.stringify(manifest))).digest).toBe(manifest.digest);

    const fields = new Map(manifest.resources[0]!.fields.map((f) => [f.id, f]));
    expect(fields.get("external_id")).toMatchObject({
      logicalType: "uuid",
      postgresType: "uuid",
      mappingStatus: "MAPPED",
    });
    expect(fields.get("sequence_no")).toMatchObject({
      logicalType: "integer",
      postgresType: "integer",
      mappingStatus: "MAPPED",
    });
    expect(fields.get("amount")).toMatchObject({
      logicalType: "numeric",
      postgresType: "numeric",
      mappingStatus: "MAPPED",
      precision: 14,
      scale: 4,
    });
    expect(fields.get("metadata")).toMatchObject({
      logicalType: "jsonb",
      postgresType: "jsonb",
      mappingStatus: "MAPPED",
      maxBytes: 4096,
      maxDepth: 8,
      maxKeys: 128,
    });

    const physical = compileProvisioningContract(manifest, scope);
    expect(physical.profile).toBe(PROVISIONING_PROFILE_V2);
    const cols = physical.resources[0]!.columns;
    expect(cols.find((c) => c.name === "external_id")).toMatchObject({ type: "uuid", required: true });
    expect(cols.find((c) => c.name === "sequence_no")).toMatchObject({ type: "integer", required: true });
    expect(cols.find((c) => c.name === "amount")).toMatchObject({ type: "numeric(14,4)", required: true });
    expect(cols.find((c) => c.name === "metadata")).toMatchObject({ type: "jsonb", required: false });
    expect(physical.resources[0]!.checks?.find((c) => c.columns[0] === "metadata")?.normalized)
      .toBe("(pg_column_size(metadata) <= 4096)");

    const sql = compileProvisioningTransition(null, manifest, scope).statements.join("\n");
    expect(sql).toContain('"external_id" uuid NOT NULL');
    expect(sql).toContain('"sequence_no" integer NOT NULL');
    expect(sql).toContain('"amount" numeric(14,4) NOT NULL');
    expect(sql).toContain('"metadata" jsonb');
  });

  it("compiles same-tenant scoped relation as composite (tenant_id, fk) uuid foreign key", () => {
    const ir = compileResourceSchema([
      makeResource("accounts", "tenant", [{ id: "name", type: "text", required: true }]),
      makeResource("contacts", "tenant", [
        { id: "email", type: "text", required: true },
        { id: "account_id", type: "relation", required: true, targetResource: "accounts" },
      ]),
    ], scope);

    const manifest = createSchemaManifest(ir);
    const contactResource = manifest.resources.find((r) => r.id === "contacts")!;
    const accountResource = manifest.resources.find((r) => r.id === "accounts")!;
    const fkField = contactResource.fields.find((f) => f.id === "account_id")!;
    expect(fkField).toMatchObject({
      logicalType: "relation",
      postgresType: "uuid",
      mappingStatus: "REQUIRES_REVIEW",
      targetResource: "accounts",
    });

    const plan = planSchemaChanges(null, ir, { scope, expectedCurrentDigest: null });
    expect(plan.disposition).toBe("REVIEW_REQUIRED");
    expect(plan.operations.every((op) => op.status === "REQUIRES_REVIEW")).toBe(true);

    const experimental = compileExperimentalPhysicalContract(manifest, scope);
    expect(experimental.resources.find((r) => r.resourceId === "contacts")?.foreignKeyPolicy)
      .toBe("SCOPED_FK_REVIEW_REQUIRED");

    const physical = compileProvisioningContract(manifest, scope);
    const contactsPhysical = physical.resources.find((r) => r.id === "contacts")!;
    expect(contactsPhysical.columns.find((c) => c.name === "account_id")).toMatchObject({
      name: "account_id",
      type: "uuid",
      required: true,
      target: accountResource.tableName,
    });
    expect(contactsPhysical.relations).toEqual([
      {
        column: "account_id",
        table: accountResource.tableName,
        columns: ["tenant_id", "account_id"],
        targetColumns: ["tenant_id", "id"],
      },
    ]);

    const sql = compileProvisioningTransition(null, manifest, scope).statements.join("\n");
    expect(sql).toContain(
      `FOREIGN KEY ("tenant_id", "account_id") REFERENCES "${physical.namespace}"."${accountResource.tableName}" ("tenant_id", "id") ON UPDATE RESTRICT ON DELETE RESTRICT`,
    );
  });

  it("compiles same-application scoped relation as (fk) -> (id) uuid foreign key", () => {
    const ir = compileResourceSchema([
      makeResource("categories", "application", [{ id: "label", type: "text", required: true }]),
      makeResource("articles", "application", [
        { id: "title", type: "text", required: true },
        { id: "category_id", type: "relation", required: false, targetResource: "categories" },
      ]),
    ], scope);

    const manifest = createSchemaManifest(ir);
    const physical = compileProvisioningContract(manifest, scope);
    const categoriesTable = manifest.resources.find((r) => r.id === "categories")!.tableName;
    const articlesPhysical = physical.resources.find((r) => r.id === "articles")!;
    expect(articlesPhysical.relations).toEqual([
      {
        column: "category_id",
        table: categoriesTable,
        columns: ["category_id"],
        targetColumns: ["id"],
      },
    ]);
    const sql = compileProvisioningTransition(null, manifest, scope).statements.join("\n");
    expect(sql).toContain(
      `FOREIGN KEY ("category_id") REFERENCES "${physical.namespace}"."${categoriesTable}" ("id") ON UPDATE RESTRICT ON DELETE RESTRICT`,
    );
  });

  it("fails closed on unknown target resource, cross-ownership, cross-tenant/app, self-ref, and cyclic relations", () => {
    // Unknown target resource
    expect(() =>
      compileResourceSchema([
        makeResource("deals", "tenant", [
          { id: "account_id", type: "relation", required: true, targetResource: "missing_accounts" },
        ]),
      ], scope),
    ).toThrow(ResourceSchemaError);

    // Cross-ownership (tenant -> application)
    expect(() =>
      compileResourceSchema([
        makeResource("global_catalog", "application", [{ id: "name", type: "text", required: true }]),
        makeResource("tenant_orders", "tenant", [
          { id: "catalog_id", type: "relation", required: true, targetResource: "global_catalog" },
        ]),
      ], scope),
    ).toThrow(ResourceSchemaError);

    // Cross-application resource in same compile
    expect(() =>
      compileResourceSchema([
        makeResource("accounts", "tenant", [{ id: "name", type: "text", required: true }], {
          applicationId: asApplicationId("other-app"),
        }),
        makeResource("deals", "tenant", [
          { id: "account_id", type: "relation", required: true, targetResource: "accounts" },
        ]),
      ], scope),
    ).toThrow(/another application or installation/);

    // Self-referential relation
    expect(() =>
      compileResourceSchema([
        makeResource("nodes", "tenant", [
          { id: "parent_id", type: "relation", required: false, targetResource: "nodes" },
        ]),
      ], scope),
    ).toThrow(ResourceSchemaError);

    // Cyclic relation A -> B -> A
    const cyclicIr = compileResourceSchema([
      makeResource("alpha", "tenant", [
        { id: "beta_id", type: "relation", required: false, targetResource: "beta" },
      ]),
      makeResource("beta", "tenant", [
        { id: "alpha_id", type: "relation", required: false, targetResource: "alpha" },
      ]),
    ], scope);
    expect(() => compileProvisioningContract(createSchemaManifest(cyclicIr), scope))
      .toThrow(/PROVISIONING_CYCLIC_RELATION/);
  });

  it("rejects SQL injection identifiers, unsafe uuid defaults, unbounded jsonb, and keeps Candidate A safe", () => {
    // Unvalidated / SQL-like targetResource identifier
    expect(() =>
      parseResourceDefinition(
        makeResource("deals", "tenant", [
          { id: "account_id", type: "relation", required: false, targetResource: "accounts; DROP TABLE users" },
        ]),
      ),
    ).toThrow(ResourceSchemaError);

    // Unsafe UUID default expression
    expect(() =>
      parseResourceDefinition(
        makeResource("items", "tenant", [
          { id: "ref", type: "uuid", required: false, default: "gen_random_uuid()" },
        ]),
      ),
    ).toThrow(ResourceSchemaError);

    // Valid canonical lowercase UUID default
    expect(() =>
      parseResourceDefinition(
        makeResource("items", "tenant", [
          { id: "ref", type: "uuid", required: false, default: "123e4567-e89b-12d3-a456-426614174000" },
        ]),
      ),
    ).not.toThrow();

    // Unbounded jsonb or jsonb default rejected
    expect(() =>
      parseResourceDefinition(
        makeResource("items", "tenant", [
          { id: "meta", type: "jsonb", required: false } as never,
        ]),
      ),
    ).toThrow(ResourceSchemaError);
    expect(() =>
      parseResourceDefinition(
        makeResource("items", "tenant", [
          { id: "meta", type: "jsonb", maxBytes: 128, required: false, default: "{}" } as never,
        ]),
      ),
    ).toThrow(ResourceSchemaError);

    // Candidate A frozen additive column renderer still refuses uuid/numeric/relation
    const baseIr = compileResourceSchema([
      makeResource("widgets", "application", [{ id: "name", type: "text", required: true }]),
    ], scope);
    const baseManifest = createSchemaManifest(baseIr);
    const nextIr = compileResourceSchema([
      makeResource("widgets", "application", [
        { id: "name", type: "text", required: true },
        { id: "ref", type: "uuid", required: false },
      ]),
    ], scope);
    const plan = planSchemaChanges(baseManifest, nextIr, {
      scope,
      expectedCurrentDigest: baseManifest.digest,
    });
    expect(plan.disposition).toBe("PLANNED");
    expect(() => renderTrustedAdditiveColumn(plan, baseManifest, scope)).toThrow();
  });
});
