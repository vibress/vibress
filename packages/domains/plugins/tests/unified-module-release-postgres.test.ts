import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SDK_VERSION, type PluginManifest } from "@vibress/plugin-sdk";
import { parseUnifiedModuleManifest } from "@vibress/plugin-core";
import {
  PLATFORM_KERNEL_VERSION,
  asInstallationId,
  defineApplication,
} from "@vibress/platform-kernel";
import { CANONICAL_SCHEMA_VERSION } from "@vibress/schema-engine";
import {
  closeDbPool,
  getDbPool,
  PostgresApplicationRegistryStore,
} from "@vibress/database";
import { readTrustedPluginLockfileWithVerification } from "../src/application/trusted-release-attestation";
import { verifyTrustedPluginRelease } from "../src/application/operator-release-preflight";
import { verifyUnifiedModuleInstallationOwner } from "../src/application/unified-module-installation";
import { UnifiedModuleReleaseRepository } from "../src/infrastructure/unified-module-release-repository";
import {
  parseTrustedPluginLockfile,
  TrustedExternalPluginHost,
} from "../src/application/trusted-external-plugin-host";

const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];
function setTestEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}
beforeEach(async () => {
  if (process.env.VIBRESS_DISPOSABLE_ONLY !== "true") {
    throw new Error(
      "M05-E01 PostgreSQL test requires VIBRESS_DISPOSABLE_ONLY=true",
    );
  }
  const pool = getDbPool();
  const database = await pool.query<{ name: string }>(
    "SELECT current_database() AS name",
  );
  if (database.rows[0]?.name !== "m05_e01_disposable") {
    throw new Error(
      "M05-E01 test refuses a database not named m05_e01_disposable",
    );
  }
  await pool.query("TRUNCATE TABLE public.platform_installations CASCADE");
  await pool.query("DROP ROLE IF EXISTS m05_e01_runtime_probe");
  await pool.query(
    "CREATE ROLE m05_e01_runtime_probe NOLOGIN NOSUPERUSER NOBYPASSRLS",
  );
});
afterEach(async () => {
  await getDbPool().query("DROP ROLE IF EXISTS m05_e01_runtime_probe");
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
afterAll(async () => closeDbPool());

const hash = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");

async function signedUnifiedRelease(pluginId: string, entrypoint: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "vibress-m05-e01-"));
  tempDirs.push(directory);
  const artifactPath = path.join(directory, entrypoint);
  const lockfilePath = path.join(directory, "trusted.json");
  const publicKeyPath = path.join(directory, "operator.pub");
  const signaturePath = path.join(directory, "operator.sig");
  const moduleSource =
    "globalThis.__m05E01Imported = true; export default { async activate() {} };";
  await writeFile(artifactPath, moduleSource);
  const manifest: PluginManifest = {
    id: pluginId,
    name: "Disposable unified plugin",
    version: "1.0.0",
    vibressApiVersion: SDK_VERSION,
    entrypoint,
    capabilities: [],
    hooks: [],
    settingsSchema: {},
  };
  const unifiedManifest = {
    manifestVersion: 2,
    id: pluginId,
    name: manifest.name,
    version: manifest.version,
    apiVersion: `^${SDK_VERSION}`,
    entrypoint,
    dependencies: [],
    provides: { capabilities: [], resources: [], apis: [], events: [] },
    requires: { capabilities: [], events: [] },
    permissions: [],
    jobs: [],
    admin: [],
    migrations: [],
    trustTier: "trusted",
    compatibility: {
      host: `^${PLATFORM_KERNEL_VERSION}`,
      sdk: `^${SDK_VERSION}`,
      schema: {
        minimum: CANONICAL_SCHEMA_VERSION,
        maximum: CANONICAL_SCHEMA_VERSION,
      },
    },
  };
  const lockBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      plugins: [
        {
          manifest,
          unifiedManifest,
          sha256: hash(moduleSource),
        },
      ],
    }),
  );
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  await Promise.all([
    writeFile(lockfilePath, lockBytes),
    writeFile(publicKeyPath, publicKey.export({ format: "pem", type: "spki" })),
    writeFile(
      signaturePath,
      sign(null, lockBytes, privateKey).toString("base64") + "\n",
    ),
  ]);
  setTestEnv("VIBRESS_TRUSTED_PLUGIN_LOCKFILE", lockfilePath);
  setTestEnv("VIBRESS_TRUSTED_PLUGIN_REQUIRE_SIGNATURE", "1");
  setTestEnv("VIBRESS_TRUSTED_PLUGIN_PUBLIC_KEY_FILE", publicKeyPath);
  setTestEnv("VIBRESS_TRUSTED_PLUGIN_SIGNATURE_FILE", signaturePath);
  const signed = await readTrustedPluginLockfileWithVerification(lockfilePath);
  const trusted = parseTrustedPluginLockfile(signed.lockfile).get(pluginId);
  const catalog = (
    await new TrustedExternalPluginHost(lockfilePath).listTrustedCatalog()
  ).find((item) => item.manifest.id === pluginId);
  if (!trusted || !catalog?.approvalId || !signed.publicKeySha256) {
    throw new Error("signed unified release fixture failed admission");
  }
  return {
    directory,
    artifactPath,
    lockfilePath,
    lockBytes,
    moduleSource,
    manifest,
    unifiedManifest: trusted.unifiedManifest,
    evidence: {
      moduleManifest: trusted.unifiedManifest,
      manifestSha256: hash(
        JSON.stringify(parseUnifiedModuleManifest(trusted.unifiedManifest)),
      ),
      artifactSha256: trusted.sha256,
      signedLockfileSha256: hash(lockBytes),
      signerSha256: signed.publicKeySha256,
      approvalId: catalog.approvalId,
    },
  };
}

describe("M05-E01 installation ownership and durable release state (PostgreSQL)", () => {
  it("binds a signed v2 release to the provisioned single installation and reconciles durable state", async () => {
    const pool = getDbPool();
    const appId = `e01-app-${randomUUID().slice(0, 8)}`;
    const installationId = asInstallationId(
      `e01-inst-${randomUUID().slice(0, 8)}`,
    );
    const pluginId = `e01-plugin-${randomUUID().slice(0, 8)}`;
    const artifactDigest = "d".repeat(64);
    const application = defineApplication({
      id: appId,
      name: "Disposable M05-E01",
      version: "1.0.0",
    });
    const registry = new PostgresApplicationRegistryStore(pool);
    await registry.sync(application, { actor: "m05-e01-disposable" });
    await registry.registerInstallation({
      id: installationId,
      applicationId: application.id,
      environment: "test",
      artifactDigest,
      actor: "m05-e01-disposable",
      reason: "isolated M05-E01 test",
    });
    const deployment = {
      application,
      installationId,
      environment: "test",
      artifactDigest,
    } as const;
    const privilegeCheck = await pool.query<{ has_access: boolean }>(
      `SELECT has_table_privilege('m05_e01_runtime_probe', relation, 'SELECT') AS has_access
         FROM unnest(ARRAY[
           'public.plugin_unified_module_installations',
           'public.plugin_unified_module_release_state',
           'public.plugin_unified_module_release_audit'
         ]) AS tables(relation)`,
    );
    expect(privilegeCheck.rows.every((row) => !row.has_access)).toBe(true);
    const owner = await verifyUnifiedModuleInstallationOwner({
      ...deployment,
      client: pool,
    });
    expect(owner).toMatchObject({
      installationId,
      applicationId: application.id,
      artifactDigest,
    });
    await expect(
      verifyUnifiedModuleInstallationOwner({
        ...deployment,
        artifactDigest: "f".repeat(64),
        client: pool,
      }),
    ).rejects.toThrow("Deployment verification failed");
    await expect(
      verifyUnifiedModuleInstallationOwner({
        ...deployment,
        environment: "unregistered",
        client: pool,
      }),
    ).rejects.toThrow("Deployment verification failed");

    const release = await signedUnifiedRelease(pluginId, "plugin.mjs");
    await pool.query(
      `INSERT INTO public.plugins
         (id,manifest_id,name,version,vibress_api_version,entrypoint,capabilities,hooks,settings_schema)
       VALUES ($1,$1,$2,$3,$4,$5,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb)`,
      [
        pluginId,
        release.manifest.name,
        release.manifest.version,
        release.manifest.vibressApiVersion,
        release.manifest.entrypoint,
      ],
    );
    const repository = new UnifiedModuleReleaseRepository(pool);
    await expect(
      repository.persistReconciliation(pluginId, deployment),
    ).rejects.toThrow("UNIFIED_MODULE_INSTALLATION_BINDING_UNAVAILABLE");
    await repository.enroll(
      pluginId,
      deployment,
      "owner-approved-disposable-test",
    );
    await expect(
      verifyTrustedPluginRelease(release.lockfilePath),
    ).resolves.toHaveLength(1);
    setTestEnv(
      "VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256",
      release.evidence.signerSha256,
    );
    await expect(
      verifyTrustedPluginRelease(release.lockfilePath),
    ).rejects.toThrow("OPERATOR_SIGNER_REVOKED");
    delete process.env.VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256;

    const first = await repository.persistReconciliation(pluginId, deployment);
    expect(first).toMatchObject({
      pluginId,
      installationId,
      applicationId: appId,
      approvalRevision: 1,
      state: "approved",
      releaseId: `${pluginId}@1.0.0:${release.evidence.artifactSha256}`,
      signerSha256: release.evidence.signerSha256,
      signedLockfileSha256: release.evidence.signedLockfileSha256,
      approvalId: release.evidence.approvalId,
    });
    expect(first.canonicalManifest).toBe(
      JSON.stringify(parseUnifiedModuleManifest(release.unifiedManifest)),
    );
    expect(
      await pool
        .query(
          "SELECT count(*)::int AS n FROM public.plugin_unified_module_release_audit WHERE plugin_id=$1",
          [pluginId],
        )
        .then((result) => result.rows[0]?.n),
    ).toBe(1);

    const restartResults = await Promise.all([
      repository.persistReconciliation(pluginId, deployment),
      repository.persistReconciliation(pluginId, deployment),
    ]);
    expect(
      restartResults.map((result) => result.approvalRevision).sort(),
    ).toEqual([2, 3]);
    expect(
      await pool
        .query(
          "SELECT count(*)::int AS n FROM public.plugin_unified_module_release_audit WHERE plugin_id=$1",
          [pluginId],
        )
        .then((result) => result.rows[0]?.n),
    ).toBe(3);

    await pool.query(
      `UPDATE public.plugin_unified_module_release_state
          SET approval_revision=approval_revision+1,artifact_sha256=$2,reconciliation_sha256=$3
        WHERE plugin_id=$1`,
      [pluginId, "e".repeat(64), "f".repeat(64)],
    );
    const reconciledAfterDrift = await repository.persistReconciliation(
      pluginId,
      deployment,
    );
    expect(reconciledAfterDrift.artifactSha256).toBe(
      release.evidence.artifactSha256,
    );

    const secondInstallationId = asInstallationId(
      `e01-inst-${randomUUID().slice(0, 8)}`,
    );
    await pool.query(
      "INSERT INTO public.platform_installations (id,application_id,environment,artifact_digest) VALUES ($1,$2,'test',$3)",
      [secondInstallationId, appId, artifactDigest],
    );
    await expect(
      verifyUnifiedModuleInstallationOwner({ ...deployment, client: pool }),
    ).rejects.toThrow("UNIFIED_MODULE_INSTALLATION_OWNERSHIP_AMBIGUOUS");
    await expect(
      verifyUnifiedModuleInstallationOwner({
        ...deployment,
        installationId: secondInstallationId,
        client: pool,
      }),
    ).rejects.toThrow("UNIFIED_MODULE_INSTALLATION_OWNERSHIP_AMBIGUOUS");
    await expect(
      repository.persistReconciliation(pluginId, {
        ...deployment,
        installationId: secondInstallationId,
      }),
    ).rejects.toThrow("UNIFIED_MODULE_INSTALLATION_OWNERSHIP_AMBIGUOUS");
    await pool.query("DELETE FROM public.platform_installations WHERE id=$1", [
      secondInstallationId,
    ]);

    const alteredLock = JSON.parse(release.lockBytes.toString("utf8"));
    alteredLock.plugins[0].unifiedManifest.name = "Altered manifest";
    await writeFile(release.lockfilePath, JSON.stringify(alteredLock));
    await expect(
      verifyTrustedPluginRelease(release.lockfilePath),
    ).rejects.toThrow();
    await writeFile(release.lockfilePath, release.lockBytes);
    await writeFile(
      release.artifactPath,
      `${release.moduleSource}\n// tampered`,
    );
    await expect(
      verifyTrustedPluginRelease(release.lockfilePath),
    ).rejects.toThrow();
    await writeFile(release.artifactPath, release.moduleSource);
    await writeFile(
      release.lockfilePath,
      Buffer.concat([release.lockBytes, Buffer.from(" ")]),
    );
    await expect(
      verifyTrustedPluginRelease(release.lockfilePath),
    ).rejects.toThrow();
    await writeFile(release.lockfilePath, release.lockBytes);

    await pool.query(
      `UPDATE public.plugin_unified_module_release_state
          SET approval_revision=approval_revision+1,state='revoked' WHERE plugin_id=$1`,
      [pluginId],
    );
    await expect(
      repository.persistReconciliation(pluginId, deployment),
    ).rejects.toThrow("UNIFIED_MODULE_APPROVAL_REVOKED");
    await pool.query(
      "UPDATE public.plugin_unified_module_installations SET state='revoked' WHERE plugin_id=$1",
      [pluginId],
    );
    await expect(
      repository.persistReconciliation(pluginId, deployment),
    ).rejects.toThrow("UNIFIED_MODULE_INSTALLATION_BINDING_UNAVAILABLE");
    expect(
      await pool
        .query(
          "SELECT count(*)::int AS n FROM public.plugin_unified_module_release_audit WHERE plugin_id=$1",
          [pluginId],
        )
        .then((result) => result.rows[0]?.n),
    ).toBe(6);
    delete (globalThis as Record<string, unknown>).__m05E01Imported;
  }, 60_000);
});
