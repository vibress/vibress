import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { SDK_VERSION } from "@vibress/plugin-sdk";
import { asInstallationId, defineApplication, PLATFORM_KERNEL_VERSION } from "@vibress/platform-kernel";
import { CANONICAL_SCHEMA_VERSION } from "@vibress/schema-engine";
import {
  computePublicKeySha256,
  PostgresApplicationRegistryStore,
  verifyRuntimeDeploymentIdentity,
} from "@vibress/database";
import {
  resolveUnifiedModuleDeployment,
  UnifiedModuleReleaseRepository,
  VIBRESS_CORE_APPLICATION,
} from "@vibress/plugins";

const INSTALLATION_ID = "m05-e01-identity-install";
const ARTIFACT_DIGEST = "d".repeat(64);
const ENVIRONMENT = "disposable";
const temporaryDirectories: string[] = [];
const children: ChildProcess[] = [];
const originalEnv = new Map<string, string | undefined>();
let adminPool: Pool;
let runtimePool: Pool;
let workerPool: Pool;
let lockfilePath: string;
let verifierConnectionString: string;
let apiUrl: string;
let workerUrl: string;
let provenanceFile: string;
let provenanceSigFile: string;
let provenancePubFile: string;
let provenanceSignerSha256: string;
let provenancePayload: string;

function setEnv(name: string, value: string): void {
  if (!originalEnv.has(name)) originalEnv.set(name, process.env[name]);
  process.env[name] = value;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for disposable identity acceptance`);
  return value;
}

async function resolveConfiguredDeployment() {
  setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", verifierConnectionString);
  return resolveUnifiedModuleDeployment(runtimePool);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function makeSignedV2Lockfile(): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "vibress-m05-e01-identity-"));
  temporaryDirectories.push(directory);
  const moduleSource = "export default { async activate() {} };\n";
  const manifest = {
    id: "m05-e01-identity-probe",
    name: "M05-E01 identity probe",
    version: "1.0.0",
    vibressApiVersion: SDK_VERSION,
    entrypoint: "probe.mjs",
    capabilities: ["events.subscribe"],
    hooks: ["onEvent"],
  };
  const lockfileBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    plugins: [{
      manifest,
      sha256: sha256(moduleSource),
      unifiedManifest: {
        manifestVersion: 2,
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        apiVersion: `^${SDK_VERSION}`,
        entrypoint: manifest.entrypoint,
        dependencies: [],
        provides: { capabilities: manifest.capabilities, resources: [], apis: [], events: [] },
        requires: { capabilities: [], events: [] },
        permissions: [], jobs: [], admin: [], migrations: [], trustTier: "trusted",
        compatibility: {
          host: `^${PLATFORM_KERNEL_VERSION}`,
          sdk: `^${SDK_VERSION}`,
          schema: { minimum: CANONICAL_SCHEMA_VERSION, maximum: CANONICAL_SCHEMA_VERSION },
        },
      },
    }],
  }));
  lockfilePath = path.join(directory, "trusted.json");
  const publicKeyPath = path.join(directory, "operator.pub");
  const signaturePath = path.join(directory, "trusted.sig");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  await writeFile(path.join(directory, manifest.entrypoint), moduleSource);
  await writeFile(lockfilePath, lockfileBytes);
  await writeFile(publicKeyPath, publicKey.export({ format: "pem", type: "spki" }));
  await writeFile(signaturePath, `${sign(null, lockfileBytes, privateKey).toString("base64")}\n`);

  setEnv("VIBRESS_TRUSTED_PLUGIN_LOCKFILE", lockfilePath);
  setEnv("VIBRESS_TRUSTED_PLUGIN_PUBLIC_KEY_FILE", publicKeyPath);
  setEnv("VIBRESS_TRUSTED_PLUGIN_SIGNATURE_FILE", signaturePath);
  setEnv("VIBRESS_TRUSTED_PLUGIN_REQUIRE_SIGNATURE", "1");
}

async function provisionArtifactProvenance(): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "vibress-m05-e01-prov-"));
  temporaryDirectories.push(directory);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const signerSha256 = computePublicKeySha256(publicKeyPem);
  const registration = await new PostgresApplicationRegistryStore(adminPool).load(VIBRESS_CORE_APPLICATION.id);
  if (!registration) throw new Error("M05-E01 registry registration unavailable for provenance payload");
  const payload = JSON.stringify({
    schemaVersion: 1,
    applicationId: VIBRESS_CORE_APPLICATION.id,
    environment: ENVIRONMENT,
    artifactDigest: ARTIFACT_DIGEST,
    manifestDigest: registration.manifestDigest,
    buildId: "build-2026-12-06",
    sourceCommit: "1234567abcdef",
    builtAt: new Date().toISOString(),
  });
  const sigBase64 = sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64");
  provenanceFile = path.join(directory, "provenance.json");
  provenanceSigFile = path.join(directory, "provenance.sig");
  provenancePubFile = path.join(directory, "provenance.pub.pem");
  await writeFile(provenanceFile, payload);
  await writeFile(provenanceSigFile, sigBase64);
  await writeFile(provenancePubFile, publicKeyPem);
  provenancePayload = payload;
  provenanceSignerSha256 = signerSha256;
  setEnv("PLATFORM_ARTIFACT_PROVENANCE_FILE", provenanceFile);
  setEnv("PLATFORM_ARTIFACT_PROVENANCE_SIGNATURE_FILE", provenanceSigFile);
  setEnv("PLATFORM_ARTIFACT_PROVENANCE_PUBLIC_KEY_FILE", provenancePubFile);
  setEnv("PLATFORM_EXPECTED_ARTIFACT_PROVENANCE_SIGNER_SHA256", signerSha256);
}

function productionEnvironment(
  port: number,
  storageRoot: string,
  databaseUrl: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: "production",
    API_PORT: String(port),
    WORKER_HEALTH_PORT: String(port + 1),
    DATABASE_URL: databaseUrl,
    REDIS_URL: requiredEnv("REDIS_URL"),
    SITE_URL: "https://m05-e01.example.test",
    ADMIN_ORIGIN: "https://m05-e01.example.test",
    PORTAL_ORIGIN: "https://m05-e01.example.test",
    CORS_ORIGINS: "https://m05-e01.example.test",
    VIBRESS_ENCRYPTION_KEY: "m05-e01-disposable-encryption-key-not-a-production-secret",
    VIBRESS_SETUP_TOKEN: "m05-e01-disposable-setup-token",
    NEWSLETTER_UNSUBSCRIBE_SECRET: "m05-e01-disposable-unsubscribe-secret",
    STRIPE_SECRET_KEY: "sk_live_disposable_no_customer_charges",
    STRIPE_WEBHOOK_SECRET: "whsec_disposable_no_customer_charges",
    STORAGE_LOCAL_ROOT: storageRoot,
    VIBRESS_INSTALLATION_ID: INSTALLATION_ID,
    PLATFORM_ENVIRONMENT: ENVIRONMENT,
    PLATFORM_ARTIFACT_DIGEST: ARTIFACT_DIGEST,
    PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL: verifierConnectionString,
    VIBRESS_TRUSTED_PLUGIN_LOCKFILE: lockfilePath,
    VIBRESS_TRUSTED_PLUGIN_PUBLIC_KEY_FILE: process.env.VIBRESS_TRUSTED_PLUGIN_PUBLIC_KEY_FILE,
    VIBRESS_TRUSTED_PLUGIN_SIGNATURE_FILE: process.env.VIBRESS_TRUSTED_PLUGIN_SIGNATURE_FILE,
    VIBRESS_TRUSTED_PLUGIN_REQUIRE_SIGNATURE: "1",
    EVENT_DELIVERY_MODE: "outbox",
    METRICS_ENABLED: "false",
    TRACING_ENABLED: "false",
  };
}

async function startAndExpectDenied(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output = `${output}${chunk}`.slice(-6000); });
  child.stderr?.on("data", (chunk: Buffer) => { output = `${output}${chunk}`.slice(-6000); });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      if (child.exitCode === 0) throw new Error("Conflicting deployment identity was accepted");
      return output;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  child.kill("SIGTERM");
  throw new Error(`Conflicting deployment identity did not fail startup: ${output}`);
}

async function startAndWait(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  healthUrl: string,
): Promise<ChildProcess> {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output = `${output}${chunk}`.slice(-6000); });
  child.stderr?.on("data", (chunk: Buffer) => { output = `${output}${chunk}`.slice(-6000); });

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await writeFile(`/tmp/vibress-m05-e01-startup-${env.API_PORT}.log`, output);
      throw new Error(`Startup process exited ${child.exitCode}: ${output}`);
    }
    try {
      const response = await fetch(healthUrl);
      if (response.ok) return child;
    } catch {
      // The listener is not open yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  child.kill("SIGTERM");
  await writeFile(`/tmp/vibress-m05-e01-startup-${env.API_PORT}.log`, output);
  throw new Error(`Startup process did not become ready at ${healthUrl}: ${output}`);
}

beforeAll(async () => {
  if (process.versions.node !== "24.22.3") {
    throw new Error(`Expected Node 24.22.3, got ${process.versions.node}`);
  }
  if (process.env.VIBRESS_DISPOSABLE_ONLY !== "true") {
    throw new Error("M05-E01 deployment identity test requires VIBRESS_DISPOSABLE_ONLY=true");
  }
  runtimePool = new Pool({
    connectionString: requiredEnv("VIBRESS_DISPOSABLE_RUNTIME_DATABASE_URL"),
  });
  workerPool = new Pool({
    connectionString: requiredEnv("VIBRESS_DISPOSABLE_WORKER_DATABASE_URL"),
  });
  const identity = await runtimePool.query<{ name: string; version: string }>(
    "SELECT current_database() AS name,current_setting('server_version_num') AS version",
  );
  if (identity.rows[0]?.name !== "m05_e01_disposable" ||
      Number(identity.rows[0]?.version) !== 160016) {
    throw new Error("Expected the isolated PostgreSQL 16.16 database m05_e01_disposable");
  }
  const redis = new URL(requiredEnv("REDIS_URL"));
  if (!(["127.0.0.1", "localhost"].includes(redis.hostname)) || redis.port !== "56379") {
    throw new Error("Expected isolated loopback Redis on port 56379");
  }
  adminPool = new Pool({ connectionString: requiredEnv("VIBRESS_DISPOSABLE_ADMIN_DATABASE_URL") });
  const adminIdentity = await adminPool.query<{ name: string }>("SELECT current_database() AS name");
  if (adminIdentity.rows[0]?.name !== "m05_e01_disposable") {
    throw new Error("Disposable admin connection points to the wrong database");
  }
  await adminPool.query("TRUNCATE public.platform_installations CASCADE");
  await new PostgresApplicationRegistryStore(adminPool).sync(VIBRESS_CORE_APPLICATION, {
    actor: "m05-e01-disposable-identity-test",
  });
  await new PostgresApplicationRegistryStore(adminPool).registerInstallation({
    id: INSTALLATION_ID,
    applicationId: VIBRESS_CORE_APPLICATION.id,
    environment: ENVIRONMENT,
    artifactDigest: ARTIFACT_DIGEST,
    actor: "m05-e01-disposable-identity-test",
    reason: "bounded API/Worker startup identity acceptance",
  });
  await makeSignedV2Lockfile();

  setEnv("PLATFORM_ENVIRONMENT", ENVIRONMENT);
  setEnv("PLATFORM_ARTIFACT_DIGEST", ARTIFACT_DIGEST);
  verifierConnectionString = requiredEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL");
  setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", verifierConnectionString);
  setEnv("VIBRESS_INSTALLATION_ID", INSTALLATION_ID);
  apiUrl = "http://127.0.0.1:57881/health/ready";
  workerUrl = "http://127.0.0.1:57883/health/ready";
});

afterAll(async () => {
  const runningChildren = children.splice(0);
  for (const child of runningChildren) {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
  await Promise.all(runningChildren.map((child) => child.exitCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()))));
  await runtimePool?.end();
  await workerPool?.end();
  if (adminPool) await adminPool.end();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  originalEnv.clear();
});

describe("M05-E01 normal deployment identity composition", () => {
  it("accepts one registry identity through the read-only verifier and denies stale or unsafe identity", async () => {
    const deployment = await resolveConfiguredDeployment();
    expect(deployment).toMatchObject({
      application: { id: VIBRESS_CORE_APPLICATION.id, version: PLATFORM_KERNEL_VERSION },
      installationId: INSTALLATION_ID,
      environment: ENVIRONMENT,
      artifactDigest: ARTIFACT_DIGEST,
    });
    expect(process.env.PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL).toBeUndefined();

    for (const processPool of [runtimePool, workerPool]) {
      const read = await processPool.query<{ allowed: boolean }>(
        "SELECT has_table_privilege(current_user, 'public.platform_installations', 'SELECT') AS allowed",
      );
      expect(read.rows[0]?.allowed).toBe(true);
      await expect(processPool.query(
        "UPDATE public.platform_installations SET environment = environment WHERE false",
      )).rejects.toMatchObject({ code: "42501" });
    }

    setEnv("PLATFORM_ARTIFACT_DIGEST", "e".repeat(64));
    await expect(resolveConfiguredDeployment()).rejects.toThrow(/pinned to artifact/);
    setEnv("PLATFORM_ARTIFACT_DIGEST", ARTIFACT_DIGEST);

    setEnv("PLATFORM_ENVIRONMENT", "wrong-environment");
    await expect(resolveConfiguredDeployment()).rejects.toThrow(/registered for environment/);
    setEnv("PLATFORM_ENVIRONMENT", ENVIRONMENT);

    setEnv("VIBRESS_INSTALLATION_ID", "wrong-installation");
    await expect(resolveConfiguredDeployment()).rejects.toThrow(/installation/i);
    setEnv("VIBRESS_INSTALLATION_ID", INSTALLATION_ID);

    setEnv("PLATFORM_ARTIFACT_DIGEST", " ");
    await expect(resolveConfiguredDeployment()).rejects.toThrow(/PLATFORM_ARTIFACT_DIGEST is required/);
    setEnv("PLATFORM_ARTIFACT_DIGEST", ARTIFACT_DIGEST);

    const correctVerifierUrl = verifierConnectionString;
    const ownerVerifier = new URL(requiredEnv("VIBRESS_DISPOSABLE_ADMIN_DATABASE_URL"));
    setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", ownerVerifier.toString());
    await expect(resolveUnifiedModuleDeployment(runtimePool)).rejects.toThrow();
    setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", correctVerifierUrl);

    const unavailableVerifier = new URL(correctVerifierUrl);
    unavailableVerifier.port = "1";
    setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", unavailableVerifier.toString());
    await expect(resolveUnifiedModuleDeployment(runtimePool)).rejects.toThrow(/connect|timeout|verifier/i);
    setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", correctVerifierUrl);

    await expect(verifyRuntimeDeploymentIdentity({
      runtimeClient: runtimePool,
      verifierConnectionString: correctVerifierUrl,
      application: defineApplication({
        id: "m05-e01-wrong-application",
        name: "Wrong application identity",
        version: PLATFORM_KERNEL_VERSION,
      }),
      installationId: asInstallationId(INSTALLATION_ID),
      environment: ENVIRONMENT,
      artifactDigest: ARTIFACT_DIGEST,
    })).rejects.toThrow(/application|installation/i);
  });

  it("starts the real API and Worker compositions with the same production-shaped identity", async () => {
    const storage = await mkdtemp(path.join(tmpdir(), "vibress-m05-e01-services-"));
    temporaryDirectories.push(storage);
    await provisionArtifactProvenance();
    const applicationManifestPath = path.join(storage, "application-manifest.json");
    await writeFile(applicationManifestPath, JSON.stringify(VIBRESS_CORE_APPLICATION));
    setEnv("PLATFORM_APPLICATION_MANIFEST_PATH", applicationManifestPath);
    setEnv("PLATFORM_INSTALLATION_ID", INSTALLATION_ID);
    const apiEnv = productionEnvironment(
      57881, storage, requiredEnv("VIBRESS_DISPOSABLE_RUNTIME_DATABASE_URL"),
    );
    const workerEnv = productionEnvironment(
      57882, storage, requiredEnv("VIBRESS_DISPOSABLE_WORKER_DATABASE_URL"),
    );
    await startAndWait(
      process.execPath,
      ["--import", "tsx", "apps/api/src/main.ts"],
      apiEnv,
      apiUrl,
    );
    await startAndWait(
      process.execPath,
      ["--import", "tsx", "apps/worker/src/main.ts"],
      workerEnv,
      workerUrl,
    );

    const staleApiEnv = {
      ...apiEnv,
      API_PORT: "57885",
      PLATFORM_ARTIFACT_DIGEST: "e".repeat(64),
    };
    const denialOutput = await startAndExpectDenied(
      process.execPath,
      ["--import", "tsx", "apps/api/src/main.ts"],
      staleApiEnv,
    );
    expect(denialOutput).toMatch(/pinned to artifact/);

    const staleWorkerEnv = {
      ...workerEnv,
      API_PORT: "57886",
      WORKER_HEALTH_PORT: "57887",
      PLATFORM_ARTIFACT_DIGEST: "e".repeat(64),
    };
    const workerDenialOutput = await startAndExpectDenied(
      process.execPath,
      ["--import", "tsx", "apps/worker/src/main.ts"],
      staleWorkerEnv,
    );
    expect(workerDenialOutput).toMatch(/Approved release admission failed/);
  }, 30_000);

  it("verifies Ed25519 artifact provenance and authorizes mixed-binary rolling rollout windows", async () => {
    setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", verifierConnectionString);
    setEnv("PLATFORM_ENVIRONMENT", ENVIRONMENT);
    setEnv("PLATFORM_ARTIFACT_DIGEST", ARTIFACT_DIGEST);
    setEnv("VIBRESS_INSTALLATION_ID", INSTALLATION_ID);
    const verified = await resolveUnifiedModuleDeployment(runtimePool);
    expect(verified?.artifactDigest).toBe(ARTIFACT_DIGEST);

    // Revoked signer is denied
    setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", verifierConnectionString);
    setEnv("PLATFORM_REVOKED_ARTIFACT_PROVENANCE_SIGNERS", provenanceSignerSha256);
    await expect(resolveUnifiedModuleDeployment(runtimePool)).rejects.toThrow(/revoked/);
    setEnv("PLATFORM_REVOKED_ARTIFACT_PROVENANCE_SIGNERS", "");

    // Tampered provenance payload is denied
    setEnv("PLATFORM_DEPLOYMENT_VERIFIER_DATABASE_URL", verifierConnectionString);
    await writeFile(provenanceFile, provenancePayload.replace("build-2026-12-06", "tampered-build"));
    await expect(resolveUnifiedModuleDeployment(runtimePool)).rejects.toThrow(/signature verification failed/);
    await writeFile(provenanceFile, provenancePayload);

    // Mixed-binary rolling rollout window allows previous artifact digest while active, then denies once closed
    const oldArtifactDigest = "c".repeat(64);
    const oldLockSha = "1".repeat(64);
    const newLockSha = "2".repeat(64);
    const windowId = `rollout-${Date.now()}`;
    const repo = new UnifiedModuleReleaseRepository(adminPool);
    await repo.startRolloutWindow({
      id: windowId,
      deployment: {
        application: VIBRESS_CORE_APPLICATION,
        installationId: asInstallationId(INSTALLATION_ID),
        environment: ENVIRONMENT,
        artifactDigest: ARTIFACT_DIGEST,
      },
      fromArtifactDigest: oldArtifactDigest,
      toArtifactDigest: ARTIFACT_DIGEST,
      fromLockfileSha256: oldLockSha,
      toLockfileSha256: newLockSha,
      ttlSeconds: 300,
      startedBy: "test-operator",
    });

    const rollingResult = await verifyRuntimeDeploymentIdentity({
      runtimeClient: runtimePool,
      verifierConnectionString,
      application: VIBRESS_CORE_APPLICATION,
      installationId: asInstallationId(INSTALLATION_ID),
      environment: ENVIRONMENT,
      artifactDigest: oldArtifactDigest,
    });
    expect(rollingResult.rolloutWindow?.id).toBe(windowId);

    await repo.closeRolloutWindow(windowId, "completed", "test-operator");
    await expect(
      verifyRuntimeDeploymentIdentity({
        runtimeClient: runtimePool,
        verifierConnectionString,
        application: VIBRESS_CORE_APPLICATION,
        installationId: asInstallationId(INSTALLATION_ID),
        environment: ENVIRONMENT,
        artifactDigest: oldArtifactDigest,
      }),
    ).rejects.toThrow(/pinned to artifact/);
  });
});
