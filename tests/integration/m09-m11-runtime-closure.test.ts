import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { S3StorageProvider } from "@vibress/storage-s3";
import {
  asApplicationId,
  asPrincipalId,
  asTenantId,
  buildSelfHostableDeploymentPlan,
  planForwardFixPromotion,
  type VerifiedPrincipal,
} from "@vibress/platform-kernel";
import { Queue, QUEUE_NAMES, getBullMqRedisConnection, getQueueIsolationOptions } from "@vibress/queue";
import { executePersistedTenantOffboarding, verifyTenantScope, type VerifiedScope } from "@vibress/tenancy";
import {
  compileCrudContracts,
  compileParameterizedCrudSql,
  compileResourceSchema,
  createSchemaManifest,
  defineResource,
} from "@vibress/schema-engine";
import { crmScope } from "../../packages/schema-engine/src/fixtures/crm";
import {
  parseUnifiedModuleManifest,
  planModuleUpgrade,
  signModuleArtifact,
  verifyModuleAdmission,
} from "@vibress/plugin-core";
import {
  assertVisualAccessibilityAndRtl,
  buildIsolatedPreviewConfig,
  syncVisualWithCode,
  type VisualAppIr,
} from "@vibress/api-contracts";

const s3Provider = new S3StorageProvider({
  providerType: "minio",
  endpoint: "http://127.0.0.1:9000",
  region: "us-east-1",
  bucket: "vibress-test-bucket",
  accessKeyId: "minioadmin",
  secretAccessKey: "minioadmin",
  forcePathStyle: true,
});

const fixture = {
  applicationId: `app-m02c-s3-${randomUUID()}`,
  installationId: `install-m02c-s3-${randomUUID()}`,
  tenantId: `tenant-m02c-s3-${randomUUID()}`,
  principalId: `principal-m02c-s3-${randomUUID()}`,
};
const objectKey = `${fixture.tenantId}/avatar.png`;

let pool: Pool;
let queue: Queue;

function scopeFor(): VerifiedScope {
  const applicationId = asApplicationId(fixture.applicationId);
  const tenantId = asTenantId(fixture.tenantId);
  const principalId = asPrincipalId(fixture.principalId);
  const permissions = ["tenant.offboard"];
  const principal: VerifiedPrincipal = {
    id: principalId,
    kind: "staff",
    applicationId,
    tenantIds: [tenantId],
    roles: ["owner"],
    permissions,
  };
  return verifyTenantScope({
    applicationId,
    tenantId,
    principal,
    membership: {
      applicationId,
      tenantId,
      principalId,
      active: true,
      roles: ["owner"],
      permissions,
    },
    authorization: { allowed: true, permissions, policyVersion: "m02c-s3-v1" },
  });
}

describe("Phase C/D closure: Live MinIO S3 offboarding, M04/M05/M09/M11 runtime checks", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
    await s3Provider.put({ key: objectKey, body: Buffer.from("png-bytes"), contentType: "image/png" });
    queue = new Queue(QUEUE_NAMES.PLATFORM_ACTIONS, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });
  }, 20000);

  afterAll(async () => {
    try {
      await s3Provider.delete(objectKey);
    } catch {
      // ignore cleanup error
    }
    if (queue) await queue.close();
    if (pool) {
      await pool.query(`DELETE FROM platform_tenant_offboarding_jobs WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.query(`DELETE FROM platform_tenant_tombstones WHERE installation_id = $1`, [
        fixture.installationId,
      ]);
      await pool.end();
    }
  });

  it("M02 Track C: deletes real MinIO S3 tenant prefix objects during persisted offboarding", async () => {
    expect(await s3Provider.exists(objectKey)).toBe(true);
    const res = await executePersistedTenantOffboarding({
      pool,
      installationId: fixture.installationId,
      scope: scopeFor(),
      legalHold: false,
      executeDestructive: true,
      destructiveAuthorization: { approvedBy: "m09-m11-test-harness", reason: "integration test execution" },
      reason: "s3 + pg offboarding",
      surfaces: ["POSTGRES", "OBJECT_STORAGE", "QUEUE"],
      exportSqlRows: async () => ({ objects: 1 }),
      deleteSqlTenantData: async () => {},
      purgeQueueJobs: async () => 0,
      deleteS3Prefix: async () => {
        await s3Provider.delete(objectKey);
        return 1;
      },
    });
    expect(res.status).toBe("COMPLETED");
    expect(res.deletedS3Objects).toBe(1);
    expect(res.backupErasureClaim).toBe("NOT_CLAIMED");
    expect(await s3Provider.exists(objectKey)).toBe(false);
  });

  it("M04/M05/M09/M11: verifies query guardrails, signed module upgrade, visual bindings, and self-hosted deployment", () => {
    const contact = defineResource({
      ...crmScope,
      id: "contact",
      ownership: "tenant",
      fields: [{ id: "full_name", type: "text", required: true }],
    });
    const ir = compileResourceSchema([contact], crmScope);
    const manifest = createSchemaManifest(ir);
    const compiled = compileCrudContracts(manifest, {
      ...crmScope,
      expectedManifestDigest: manifest.digest,
      exposure: [{ resourceId: "contact", fields: ["full_name"] }],
    });
    const listOp = compiled.operations.find((o) => o.action === "list")!;
    const sql = compileParameterizedCrudSql(listOp, {
      installationId: "i1",
      applicationId: crmScope.applicationId,
      tenantId: "t1",
      principalId: "u1",
      permissions: ["resource:contact:list"],
    });
    expect(sql.estimatedCost).toBeLessThanOrEqual(25);

    const m1 = parseUnifiedModuleManifest({
      manifestVersion: 1,
      id: "crm-mod",
      name: "CRM Mod",
      version: "1.0.0",
      apiVersion: "^1.0.0",
      entrypoint: "dist/index.js",
      dependencies: [],
      provides: { capabilities: [], resources: [], apis: [], events: [] },
      requires: { capabilities: [], events: [] },
      permissions: [],
      jobs: [],
      admin: [],
      migrations: [],
      trustTier: "trusted",
    });
    const m2 = parseUnifiedModuleManifest({ ...m1, version: "1.1.0" });
    const sha = "a".repeat(64);
    const signed = signModuleArtifact(m2, sha, "k1", "s1");
    verifyModuleAdmission(signed, {
      trustedKeys: { k1: "s1" },
      actualArtifactSha256: sha,
      executionMode: "isolated_sandbox",
    });
    expect(planModuleUpgrade(m1, m2, "1.2.0").rollbackVersion).toBe("1.0.0");

    const visualIr: VisualAppIr = {
      irVersion: 1,
      studioDocumentVersion: 1,
      appId: "crm-app",
      forms: [{ id: "f1", fields: [{ id: "name", label: "الاسم", kind: "text", required: true }] }],
      pages: [{ id: "p1", route: "/ar/crm", locale: "ar", dir: "rtl", developerOwned: false, bindings: ["contacts.list"] }],
    };
    assertVisualAccessibilityAndRtl(visualIr);
    expect(syncVisualWithCode(visualIr, visualIr).pages[0]?.bindings).toEqual(["contacts.list"]);
    expect(buildIsolatedPreviewConfig("crm-app", "https://preview.local").injectProductionSecrets).toBe(false);

    const deploy = buildSelfHostableDeploymentPlan({
      installationId: "install-self",
      target: "docker-compose",
      requiresProprietaryControlPlane: false,
      isolatedSecretScope: true,
      tlsEnabled: true,
      deployRoleIsSuperuser: false,
    });
    expect(deploy.selfHostable).toBe(true);
    expect(planForwardFixPromotion(63, 64).strategy).toBe("forward-fix");
  });
});
