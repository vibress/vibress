import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SDK_VERSION } from "@vibress/plugin-sdk";
import { asInstallationId, defineApplication } from "@vibress/platform-kernel";
import {
  closeDbPool,
  getDbPool,
  PostgresApplicationRegistryStore,
} from "@vibress/database";
import { closeRedisClient, getRedisClient } from "@vibress/cache";
import { Queue, QUEUE_NAMES, getBullMqRedisConnection } from "@vibress/queue";
import {
  pluginEventLedger,
  UnifiedModuleReleaseRepository,
} from "@vibress/plugins";
import {
  createPluginsService,
  pluginsService as defaultPluginsService,
  setPluginsService,
} from "../../apps/api/src/services";
import { PluginEventWorker } from "../../apps/worker/src/processors/plugin-event-worker";
import type { UnifiedModuleDeploymentConfig } from "@vibress/plugins";

const originalEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];
const services: Array<ReturnType<typeof createPluginsService>> = [];
const workers: PluginEventWorker[] = [];
const hash = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");

function setEnv(key: string, value: string): void {
  if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
  process.env[key] = value;
}

function clearEnv(key: string): void {
  if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
  delete process.env[key];
}

beforeEach(async () => {
  if (process.env.VIBRESS_DISPOSABLE_ONLY !== "true") {
    throw new Error(
      "M05-E01 runtime test requires VIBRESS_DISPOSABLE_ONLY=true",
    );
  }
  const pool = getDbPool();
  const identity = await pool.query<{ name: string; version: string }>(
    "SELECT current_database() AS name,current_setting('server_version_num') AS version",
  );
  if (
    identity.rows[0]?.name !== "m05_e01_disposable" ||
    Number(identity.rows[0]?.version) !== 160016
  ) {
    throw new Error(
      "M05-E01 runtime test requires disposable PostgreSQL 16.16 database m05_e01_disposable",
    );
  }
  const redisUrl = new URL(process.env.REDIS_URL ?? "");
  if (
    !["127.0.0.1", "localhost"].includes(redisUrl.hostname) ||
    redisUrl.port !== "56379"
  ) {
    throw new Error(
      "M05-E01 runtime test requires the isolated Redis endpoint on port 56379",
    );
  }
  await getRedisClient().flushdb();
  await pool.query("TRUNCATE TABLE public.plugin_event_receipts");
  await pool.query("TRUNCATE TABLE public.platform_installations CASCADE");
  setEnv("VIBRESS_M05_E01_RUNTIME_EXECUTION", "1");
  clearEnv("VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256");
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
  await Promise.all(services.splice(0).map((service) => service.shutdown()));
  setPluginsService(defaultPluginsService);
  await Promise.all(
    tempDirs
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalEnv.clear();
});

afterAll(async () => {
  await closeRedisClient();
  await closeDbPool();
});

async function fixture() {
  const pool = getDbPool();
  const token = randomUUID().replaceAll("-", "").slice(0, 12);
  const pluginId = `m05-e01-${token}`;
  const publicationId = `m05-e01-pub-${token}`;
  const workspaceId = `m05-e01-ws-${token}`;
  const hostName = `m05-e01-${token}.test`;
  const application = defineApplication({
    id: `m05-e01-app-${token}`,
    name: "M05-E01 isolated plugin runtime",
    version: "1.0.0",
  });
  const installationId = asInstallationId(`m05-e01-inst-${token}`);
  const deployment: UnifiedModuleDeploymentConfig = {
    application,
    installationId,
    environment: "test",
    artifactDigest: "d".repeat(64),
  };
  const registry = new PostgresApplicationRegistryStore(pool);
  await registry.sync(application, {
    actor: "m05-e01-disposable-runtime-test",
  });
  await registry.registerInstallation({
    id: installationId,
    applicationId: application.id,
    environment: deployment.environment,
    artifactDigest: deployment.artifactDigest,
    actor: "m05-e01-disposable-runtime-test",
    reason: "isolated M05-E01 runtime acceptance",
  });
  await pool.query("INSERT INTO workspaces(id,name,slug) VALUES ($1,$2,$3)", [
    workspaceId,
    "M05-E01 runtime fixture",
    `m05-e01-${token}`,
  ]);
  await pool.query(
    "INSERT INTO publications(id,workspace_id,name,slug,domain) VALUES ($1,$2,$3,$4,$5)",
    [
      publicationId,
      workspaceId,
      "M05-E01 runtime fixture",
      `m05-e01-${token}`,
      hostName,
    ],
  );

  const directory = await mkdtemp(
    path.join(tmpdir(), "vibress-m05-e01-runtime-"),
  );
  tempDirs.push(directory);
  const artifactPath = path.join(directory, "plugin.mjs");
  const lockfilePath = path.join(directory, "trusted-plugins.json");
  const publicKeyPath = path.join(directory, "operator-public.pem");
  const signaturePath = path.join(directory, "operator.sig");
  const markerPath = path.join(directory, "execution.log");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = {
    id: pluginId,
    name: "M05-E01 signed runtime fixture",
    version: "1.0.0",
    vibressApiVersion: SDK_VERSION,
    entrypoint: "plugin.mjs",
    capabilities: ["events.subscribe", "extension.routes.public"],
    hooks: ["post.published"],
    settingsSchema: {},
  };
  const unifiedManifest = {
    manifestVersion: 2,
    id: pluginId,
    name: manifest.name,
    version: manifest.version,
    apiVersion: `^${SDK_VERSION}`,
    entrypoint: manifest.entrypoint,
    dependencies: [],
    provides: {
      capabilities: manifest.capabilities,
      resources: [],
      apis: [],
      events: [],
    },
    requires: { capabilities: [], events: [] },
    permissions: [],
    jobs: [],
    admin: [],
    migrations: [],
    trustTier: "trusted",
    compatibility: {
      host: "^1.0.0",
      sdk: `^${SDK_VERSION}`,
      schema: { minimum: 1, maximum: 1 },
    },
  };
  const moduleSource = (label: string) => `
    import { appendFile } from "node:fs/promises";
    const mark = (value) => appendFile(${JSON.stringify(markerPath)}, value + "\\n");
    await mark("${label}-evaluated");
    export default {
      async activate() { await mark("${label}-activated"); },
      async onEvent(name, payload) { await mark("${label}-event-" + payload.message); },
      routes: [{
        id: "signed-action",
        audience: "public",
        method: "GET",
        response: { fields: { message: "string" }, required: ["message"] },
        async handle() {
          await mark("${label}-api-action");
          return { message: "verified-signed-action" };
        }
      }]
    };
  `;
  const makeLockfile = (
    source: string,
    moduleManifest = unifiedManifest,
    pluginManifest = manifest,
  ) => {
    const artifactSha256 = hash(source);
    const content = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            manifest: pluginManifest,
            unifiedManifest: moduleManifest,
            sha256: artifactSha256,
          },
        ],
      }),
    );
    return { content, artifactSha256 };
  };
  const writeSigned = async (
    source: string,
    moduleManifest = unifiedManifest,
    pluginManifest = manifest,
  ) => {
    const release = makeLockfile(source, moduleManifest, pluginManifest);
    await Promise.all([
      writeFile(artifactPath, source),
      writeFile(lockfilePath, release.content),
      writeFile(
        signaturePath,
        sign(null, release.content, privateKey).toString("base64") + "\n",
      ),
    ]);
    return release;
  };
  const initial = await writeSigned(moduleSource("original"));
  await writeFile(
    publicKeyPath,
    publicKey.export({ format: "pem", type: "spki" }),
  );
  setEnv("VIBRESS_TRUSTED_PLUGIN_LOCKFILE", lockfilePath);
  setEnv("VIBRESS_TRUSTED_PLUGIN_REQUIRE_SIGNATURE", "1");
  setEnv("VIBRESS_TRUSTED_PLUGIN_PUBLIC_KEY_FILE", publicKeyPath);
  setEnv("VIBRESS_TRUSTED_PLUGIN_SIGNATURE_FILE", signaturePath);

  const api = createPluginsService(deployment);
  services.push(api);
  const catalog = await new (
    await import("../../packages/domains/plugins/src/application/trusted-external-plugin-host")
  ).TrustedExternalPluginHost(lockfilePath, deployment).listTrustedCatalog();
  const approved = catalog.find((entry) => entry.manifest.id === pluginId);
  if (!approved?.approvalId)
    throw new Error("signed v2 runtime fixture was not admitted");
  const plugin = await api.registerOperatorPlugin(
    pluginId,
    null,
    approved.approvalId,
  );
  const releaseRepository = new UnifiedModuleReleaseRepository(pool);
  await releaseRepository.enroll(
    plugin.id,
    deployment,
    "isolated-runtime-test-authorization",
  );
  const durableRelease = await releaseRepository.persistReconciliation(
    plugin.id,
    deployment,
  );
  return {
    api,
    plugin,
    deployment,
    publicationId,
    hostName,
    markerPath,
    artifactPath,
    lockfilePath,
    publicKeyPath,
    signaturePath,
    application,
    installationId,
    privateKey,
    manifest,
    unifiedManifest,
    writeSigned,
    originalSource: moduleSource("original"),
    initial,
    durableRelease,
  };
}

async function readMarkers(filePath: string): Promise<string[]> {
  try {
    return (await readFile(filePath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function waitForReceipt(id: string, timeoutMs = 20_000): Promise<string> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const row = await getDbPool().query<{ status: string }>(
      "SELECT status FROM public.plugin_event_receipts WHERE id=$1",
      [id],
    );
    if (
      row.rows[0]?.status === "executed" ||
      row.rows[0]?.status === "retired"
    ) {
      return row.rows[0].status;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("plugin event did not reach a terminal receipt state");
}

function workerEvent(f: Awaited<ReturnType<typeof fixture>>, message: string) {
  return {
    schemaVersion: 1 as const,
    scope: "publication" as const,
    publicationId: f.publicationId,
    pluginId: f.plugin.id,
    manifestId: f.plugin.manifestId,
    pluginVersion: f.plugin.version,
    artifactSha256: f.durableRelease.artifactSha256,
    eventId: randomUUID(),
    eventName: "post.published",
    payload: { message },
  };
}

describe("M05-E01 signed unified module through API and BullMQ Worker composition", () => {
  it("executes the verified bytes, checks durable admission on API and Worker paths, and reconstructs after restart", async () => {
    const f = await fixture();
    await f.api.activatePlugin(f.plugin.id, null);
    await f.api.setPublicationEnabled(f.plugin.id, f.publicationId, true);
    await f.api.dispatchEvent(
      f.plugin.id,
      "post.published",
      { message: "api" },
      f.publicationId,
    );
    expect(await readMarkers(f.markerPath)).toEqual([
      "original-evaluated",
      "original-activated",
      "original-event-api",
    ]);

    setPluginsService(f.api);
    const { buildApp } = await import("../../apps/api/src/main");
    const apiServer = buildApp();
    try {
      await apiServer.ready();
      const response = await apiServer.inject({
        method: "GET",
        url: `/api/content/v1/extensions/${f.plugin.manifestId}/v1/signed-action`,
        headers: { host: f.hostName },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        message: "verified-signed-action",
      });
      expect(await readMarkers(f.markerPath)).toContain("original-api-action");
    } finally {
      await apiServer.close();
    }

    const firstWorker = new PluginEventWorker(f.deployment);
    workers.push(firstWorker);
    await firstWorker.start();
    const firstJob = workerEvent(f, "worker-before-restart");
    const firstId = await pluginEventLedger.admit(firstJob);
    await getDbPool().query(
      "UPDATE public.plugin_event_receipts SET updated_at=now()-interval '6 seconds' WHERE id=$1",
      [firstId],
    );
    expect(await waitForReceipt(firstId)).toBe("executed");
    expect(await readMarkers(f.markerPath)).toContain(
      "original-event-worker-before-restart",
    );
    await firstWorker.stop();
    workers.splice(workers.indexOf(firstWorker), 1);

    // A fresh Worker/service/host object has no process-local release cache;
    // it must re-read the signature, installation, release state and bytes.
    const restartedWorker = new PluginEventWorker(f.deployment);
    workers.push(restartedWorker);
    await restartedWorker.start();
    const secondJob = workerEvent(f, "worker-after-restart");
    const secondId = await pluginEventLedger.admit(secondJob);
    await getDbPool().query(
      "UPDATE public.plugin_event_receipts SET updated_at=now()-interval '6 seconds' WHERE id=$1",
      [secondId],
    );
    expect(await waitForReceipt(secondId)).toBe("executed");
    expect(await readMarkers(f.markerPath)).toContain(
      "original-event-worker-after-restart",
    );
    await restartedWorker.stop();
    workers.splice(workers.indexOf(restartedWorker), 1);

    await f.api.deactivatePlugin(f.plugin.id, null);
    const childScript = `
      import { createPluginsService } from "./apps/api/src/services.ts";

      const deployment = {
        application: {
          id: process.env.M05_APP_ID,
          name: process.env.M05_APP_NAME,
          version: "1.0.0",
          actions: {},
          http: [],
        },
        installationId: process.env.M05_INSTALLATION_ID,
        environment: "test",
        artifactDigest: process.env.M05_ARTIFACT_DIGEST,
      };
      const service = createPluginsService(deployment);
      try {
        await service.activatePlugin(process.env.M05_PLUGIN_ID, null);
        console.log("M05_E01_CHILD_RESTART_ACTIVATED");
      } finally {
        await service.shutdown();
      }
      process.exit(0);
    `;
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", childScript],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          M05_APP_ID: f.application.id,
          M05_APP_NAME: f.application.name,
          M05_INSTALLATION_ID: f.installationId,
          M05_ARTIFACT_DIGEST: f.deployment.artifactDigest,
          M05_PLUGIN_ID: f.plugin.id,
        },
      },
    );
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(child.stdout).toContain("M05_E01_CHILD_RESTART_ACTIVATED");
    expect(
      (await readMarkers(f.markerPath)).filter(
        (marker) => marker === "original-evaluated",
      ),
    ).toHaveLength(2);
  }, 50_000);

  it("rejects artifact tampering and revoked signer/approval before evaluation", async () => {
    const f = await fixture();
    await writeFile(
      f.artifactPath,
      "globalThis.__m05E01TamperedEvaluated = true;",
    );
    await expect(f.api.activatePlugin(f.plugin.id, null)).rejects.toThrow();
    expect(await readMarkers(f.markerPath)).toEqual([]);

    await f.writeSigned(f.originalSource);
    const signer = f.durableRelease.signerSha256;
    setEnv("VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256", signer);
    await expect(f.api.activatePlugin(f.plugin.id, null)).rejects.toThrow();
    expect(await readMarkers(f.markerPath)).toEqual([]);
    clearEnv("VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256");

    await getDbPool().query(
      `UPDATE public.plugin_unified_module_release_state
          SET approval_revision=approval_revision+1,state='revoked' WHERE plugin_id=$1`,
      [f.plugin.id],
    );
    await expect(f.api.activatePlugin(f.plugin.id, null)).rejects.toThrow();
    expect(await readMarkers(f.markerPath)).toEqual([]);
  });

  it("denies an altered signed manifest before evaluation", async () => {
    const altered = await fixture();
    const changedPluginManifest = {
      ...altered.manifest,
      name: "Altered signed identity",
    };
    const changedUnifiedManifest = {
      ...altered.unifiedManifest,
      name: "Altered signed identity",
    };
    await altered.writeSigned(
      altered.originalSource,
      changedUnifiedManifest,
      changedPluginManifest,
    );
    await expect(
      altered.api.activatePlugin(altered.plugin.id, null),
    ).rejects.toThrow();
    expect(await readMarkers(altered.markerPath)).toEqual([]);
  });

  it("denies persisted-state disagreement before evaluation", async () => {
    const disagreement = await fixture();
    await getDbPool().query(
      `UPDATE public.plugin_unified_module_release_state
          SET approval_revision=approval_revision+1,canonical_manifest='{}' WHERE plugin_id=$1`,
      [disagreement.plugin.id],
    );
    await expect(
      disagreement.api.activatePlugin(disagreement.plugin.id, null),
    ).rejects.toThrow();
    expect(await readMarkers(disagreement.markerPath)).toEqual([]);
  });

  it("keeps v2 denied when runtime identity is missing or cross-installation ownership is ambiguous", async () => {
    const f = await fixture();
    const unconfigured = createPluginsService();
    services.push(unconfigured);
    await expect(
      unconfigured.activatePlugin(f.plugin.id, null),
    ).rejects.toThrow();
    expect(await readMarkers(f.markerPath)).toEqual([]);

    const wrongIdentityService = createPluginsService({
      ...f.deployment,
      artifactDigest: "f".repeat(64),
    });
    services.push(wrongIdentityService);
    await expect(
      wrongIdentityService.activatePlugin(f.plugin.id, null),
    ).rejects.toThrow();
    expect(await readMarkers(f.markerPath)).toEqual([]);

    const registry = new PostgresApplicationRegistryStore(getDbPool());
    await registry.registerInstallation({
      id: asInstallationId(
        `m05-e01-sub-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      ),
      applicationId: f.deployment.application.id,
      environment: f.deployment.environment,
      artifactDigest: f.deployment.artifactDigest,
      actor: "m05-e01-disposable-runtime-test",
      reason: "cross-install substitution denial",
    });
    await expect(f.api.activatePlugin(f.plugin.id, null)).rejects.toThrow();
    expect(await readMarkers(f.markerPath)).toEqual([]);
  });

  it("rejects stale queued jobs before importing a replacement release", async () => {
    const f = await fixture();
    await f.api.activatePlugin(f.plugin.id, null);
    await f.api.setPublicationEnabled(f.plugin.id, f.publicationId, true);
    const worker = new PluginEventWorker(f.deployment);
    workers.push(worker);
    await worker.start();

    const replacementSource = `
      globalThis.__m05E01ReplacementEvaluated = true;
      export default {
        async activate() {},
        async onEvent() { globalThis.__m05E01ReplacementHandlerRan = true; },
      };
    `;
    await f.writeSigned(replacementSource);
    const job = workerEvent(f, "stale-release");
    const id = await pluginEventLedger.admit(job);
    await getDbPool().query(
      "UPDATE public.plugin_event_receipts SET updated_at=now()-interval '6 seconds' WHERE id=$1",
      [id],
    );
    const bullJobId = (await import("@vibress/plugins")).pluginEventJobId(job);
    const queue = new Queue(QUEUE_NAMES.PLUGIN_EVENTS, {
      connection: getBullMqRedisConnection(),
    });
    try {
      await queue.waitUntilReady();
      const started = Date.now();
      let attempts = 0;
      while (Date.now() - started < 12_000 && attempts === 0) {
        attempts = (await queue.getJob(bullJobId))?.attemptsMade ?? 0;
        if (attempts === 0)
          await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(attempts).toBeGreaterThan(0);
      const staleState = await (await queue.getJob(bullJobId))?.getState();
      expect(staleState).not.toBe("completed");
      expect(
        (
          await getDbPool().query<{ status: string }>(
            "SELECT status FROM public.plugin_event_receipts WHERE id=$1",
            [id],
          )
        ).rows[0]?.status,
      ).toBe("queued");
      expect(await readMarkers(f.markerPath)).not.toContain(
        "replacement-evaluated",
      );
      expect(
        (globalThis as Record<string, unknown>).__m05E01ReplacementEvaluated,
      ).toBeUndefined();
    } finally {
      await queue.close();
      delete (globalThis as Record<string, unknown>)
        .__m05E01ReplacementEvaluated;
      delete (globalThis as Record<string, unknown>)
        .__m05E01ReplacementHandlerRan;
    }
  }, 30_000);
});
