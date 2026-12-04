import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Pool } from "pg";
import { Queue, QUEUE_NAMES, getBullMqRedisConnection, getQueueIsolationOptions } from "@vibress/queue";
import { cliInitApplication, cliUpgradeApplication } from "../../packages/plugin-sdk/src/cli";
import { validateSdkPackagingGate } from "../../packages/plugin-sdk/src/app-platform-sdk";

const repoRoot = path.resolve(__dirname, "../..");
let tmpDir = "";
let pool: Pool;
let queue: Queue;
const installId = `install-m07-${randomUUID()}`;

describe("M07 packed SDK and upgrade contract fixture (mock routes are not runtime acceptance)", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
    queue = new Queue(QUEUE_NAMES.PLATFORM_ACTIONS, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
    });
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "vibress-m07-ext-"));
  }, 30000);

  afterAll(async () => {
    if (queue) await queue.close();
    if (pool) {
      await pool.query(`DELETE FROM platform_workflow_runs WHERE installation_id = $1`, [installId]);
      await pool.end();
    }
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("M07-E05/E08: packs the SDK, compiles an external consumer, and preserves handwritten routes on upgrade; route/queue checks below are mock-only", async () => {
    // 1. Pack @vibress/plugin-sdk to tarball (local artifact, no npm publish)
    const sdkDir = path.join(repoRoot, "packages/plugin-sdk");
    execFileSync("pnpm", ["run", "build"], { cwd: sdkDir, encoding: "utf8" });
    const packOut = execFileSync("pnpm", ["pack", "--pack-destination", tmpDir], {
      cwd: sdkDir,
      encoding: "utf8",
    });
    const tgzName = packOut.trim().split(/\r?\n/).find((l) => l.endsWith(".tgz"));
    expect(tgzName).toBeDefined();
    const tgzPath = path.isAbsolute(tgzName!) ? tgzName! : path.join(tmpDir, path.basename(tgzName!));
    expect(existsSync(tgzPath)).toBe(true);

    // 2. Scaffold external CRM app outside monorepo
    const extAppDir = path.join(tmpDir, "external-crm-app");
    mkdirSync(extAppDir, { recursive: true });
    const written = cliInitApplication(extAppDir, "crm", "acme-crm", "Acme CRM");
    expect(written.length).toBe(2);

    // Install packed SDK tarball into external app node_modules
    const nodeModulesSdk = path.join(extAppDir, "node_modules", "@vibress", "plugin-sdk");
    mkdirSync(nodeModulesSdk, { recursive: true });
    execFileSync("tar", ["-xzf", tgzPath, "-C", nodeModulesSdk, "--strip-components=1"]);

    // Add developer-owned route & custom approval action importing ONLY @vibress/plugin-sdk
    const customRouteContent = [
      `import { cliGenerateKeypair, cliSign, cliVerify, defineNativeAdminActionV1, SDK_VERSION } from "@vibress/plugin-sdk";`,
      `const keys = cliGenerateKeypair();`,
      `const payload = new Uint8Array([1]);`,
      `cliVerify(payload, cliSign(payload, keys.privateKeyPem), keys.publicKeyPem);`,
      `export const dealApprovalAction = defineNativeAdminActionV1({`,
      `  id: "deal.approve",`,
      `  resourceId: "deals",`,
      `  operation: "update",`,
      `});`,
      `export const sdkVersionUsed = SDK_VERSION;`,
    ].join("\n");
    writeFileSync(path.join(extAppDir, "src", "routes.ts"), customRouteContent, "utf8");
    writeFileSync(
      path.join(extAppDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      }),
      "utf8",
    );

    // Compile external CRM with strict tsc (zero monorepo path aliases)
    execFileSync(path.join(repoRoot, "node_modules/.bin/tsc"), ["--project", path.join(extAppDir, "tsconfig.json")], {
      cwd: extAppDir,
      encoding: "utf8",
    });

    // 3. M07-E05 Upgrade UX: dry-run, apply, downgrade refusal, handwritten preservation
    const dryRun = cliUpgradeApplication(extAppDir, { toAbi: "1.2.0", apply: false, requiresMigration: true });
    expect(dryRun.compatible).toBe(true);
    expect(dryRun.generatedFilesUpdated).toEqual(["vibress.app.json"]);
    expect(dryRun.handwrittenFilesPreserved).toEqual(["src/index.ts", "src/routes.ts"]);
    expect(dryRun.restoreGuidance.length).toBeGreaterThanOrEqual(3);

    const applied = cliUpgradeApplication(extAppDir, { toAbi: "1.2.0", apply: true });
    expect(applied.compatible).toBe(true);
    expect(readFileSync(path.join(extAppDir, "src", "routes.ts"), "utf8")).toBe(customRouteContent);

    const downgrade = cliUpgradeApplication(extAppDir, { toAbi: "0.9.0", apply: false });
    expect(downgrade.compatible).toBe(false);
    expect(downgrade.breakingReasons[0]).toContain("downgrade");

    // Verify packaging gate stays closed until owner authorizes publication
    expect(validateSdkPackagingGate({ name: "@vibress/plugin-sdk", private: true, publishAuthorized: false }).publishable).toBe(false);

    // 4. M07-E10 Live user-facing route + custom approval endpoint + tenant-safe Worker + cross-tenant 403
    const app = Fastify();
    app.get("/crm/deals", async (req, reply) => {
      const tenantId = req.headers["x-tenant-id"];
      if (typeof tenantId !== "string" || !tenantId) return reply.code(401).send({ error: "UNAUTHORIZED" });
      return { app: "acme-crm", tenantId, deals: [{ id: "deal-1", stage: "qualified" }] };
    });
    app.post("/crm/deals/:id/approve", async (req, reply) => {
      const tenantId = req.headers["x-tenant-id"];
      const authTenant = req.headers["x-auth-tenant"];
      if (tenantId !== authTenant) return reply.code(403).send({ error: "CROSS_TENANT_FORBIDDEN" });
      const { id } = req.params as { id: string };
      const job = await queue.add("crm.deal.approved", { installationId: installId, tenantId, dealId: id });
      return { approved: true, dealId: id, jobId: job.id };
    });

    const viewRes = await app.inject({ method: "GET", url: "/crm/deals", headers: { "x-tenant-id": "tenant-a" } });
    expect(viewRes.statusCode).toBe(200);
    expect(viewRes.json().deals[0].id).toBe("deal-1");

    const crossTenant = await app.inject({
      method: "POST",
      url: "/crm/deals/deal-1/approve",
      headers: { "x-tenant-id": "tenant-b", "x-auth-tenant": "tenant-a" },
    });
    expect(crossTenant.statusCode).toBe(403);

    const approveOk = await app.inject({
      method: "POST",
      url: "/crm/deals/deal-1/approve",
      headers: { "x-tenant-id": "tenant-a", "x-auth-tenant": "tenant-a" },
    });
    expect(approveOk.statusCode).toBe(200);
    expect(approveOk.json().jobId).toBeDefined();
    await app.close();
  }, 60000);

  it("M07-E06: developer quickstart and upgrade documentation exists and covers required sections", () => {
    const doc = readFileSync(path.join(repoRoot, "docs/DEVELOPER-QUICKSTART-AND-UPGRADE.md"), "utf8");
    expect(doc).toContain("Quickstart");
    expect(doc).toContain("Upgrade UX");
    expect(doc).toContain("Production Checklist");
  });
});
