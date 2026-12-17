import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getDbPool, type DeploymentRolloutWindowRecord } from "@vibress/database";
import {
  PLATFORM_KERNEL_VERSION,
  type ApplicationDefinition,
  type InstallationId,
} from "@vibress/platform-kernel";
import { parseUnifiedModuleManifest } from "@vibress/plugin-core";
import type { Plugin } from "../domain/plugin";
import { CANONICAL_SCHEMA_VERSION } from "@vibress/schema-engine";
import { SDK_VERSION, validateManifest } from "@vibress/plugin-sdk";
import { verifyUnifiedModuleInstallationOwner } from "../application/unified-module-installation";
import { verifyTrustedPluginReleaseSnapshot } from "../application/operator-release-preflight";
import { readTrustedPluginLockfileWithVerification } from "../application/trusted-release-attestation";
import { parseTrustedPluginLockfile } from "../application/trusted-external-plugin-host";

type DatabasePool = ReturnType<typeof getDbPool>;

export interface UnifiedModuleDeploymentConfig {
  readonly application: ApplicationDefinition;
  readonly installationId: InstallationId;
  readonly environment: string;
  readonly artifactDigest: string;
  readonly rolloutWindow?: DeploymentRolloutWindowRecord | undefined;
}

export interface DurableUnifiedModuleRelease {
  readonly pluginId: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly approvalRevision: number;
  readonly state: "approved" | "revoked";
  readonly releaseId: string;
  readonly moduleId: string;
  readonly moduleVersion: string;
  readonly canonicalManifest: string;
  readonly manifestSha256: string;
  readonly artifactSha256: string;
  readonly signedLockfileSha256: string;
  readonly signerSha256: string;
  readonly approvalId: string;
  readonly compatibilityEvidence: {
    readonly hostVersion: string;
    readonly sdkVersion: string;
    readonly platformAbi: string;
    readonly schemaVersion: number;
  };
  readonly reconciledAt: Date;
  readonly reconciliationSha256: string;
}

const SHA256 = /^[a-f0-9]{64}$/;

function requireDigest(value: string, field: string): void {
  if (!SHA256.test(value))
    throw new Error(`INVALID_UNIFIED_MODULE_${field.toUpperCase()}`);
}

/** Persistence-only API. It does not authorize or activate module execution. */
export class UnifiedModuleReleaseRepository {
  constructor(private readonly pool: DatabasePool = getDbPool()) {}

  async enroll(
    pluginId: string,
    deployment: UnifiedModuleDeploymentConfig,
    authorizationReference: string,
  ): Promise<void> {
    if (
      !authorizationReference.trim() ||
      authorizationReference.trim().length > 256
    ) {
      throw new Error("UNIFIED_MODULE_ENROLLMENT_AUTHORIZATION_REQUIRED");
    }
    const client = await this.pool.connect();
    let transaction = false;
    try {
      await client.query("BEGIN");
      transaction = true;
      const owner = await verifyUnifiedModuleInstallationOwner({
        ...deployment,
        client,
      });
      const inserted = await client.query(
        `INSERT INTO public.plugin_unified_module_installations
           (plugin_id,installation_id,application_id,state,authorization_reference,enrolled_by,enrolled_at)
         VALUES ($1,$2,$3,'active',$4,NULL,clock_timestamp())
         ON CONFLICT (plugin_id) DO NOTHING
         RETURNING plugin_id`,
        [
          pluginId,
          owner.installationId,
          owner.applicationId,
          authorizationReference.trim(),
        ],
      );
      if (inserted.rowCount === 0) {
        const existing = await client.query<{
          installation_id: string;
          application_id: string;
          state: string;
        }>(
          `SELECT installation_id,application_id,state
             FROM public.plugin_unified_module_installations
            WHERE plugin_id=$1 FOR UPDATE`,
          [pluginId],
        );
        const row = existing.rows[0];
        if (
          !row ||
          row.installation_id !== owner.installationId ||
          row.application_id !== owner.applicationId ||
          row.state !== "active"
        ) {
          throw new Error("UNIFIED_MODULE_INSTALLATION_BINDING_CONFLICT");
        }
      }
      await client.query("COMMIT");
      transaction = false;
    } catch (error) {
      if (transaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Revalidate the signed release, authoritative owner and durable approval.
   * The transaction commit is the admission point; later revocation does not
   * interrupt a handler already admitted at that point.
   */
  async assertExecutableRelease(
    plugin: Plugin,
    deployment: UnifiedModuleDeploymentConfig,
    expectedLockfileSha256: string,
    actualArtifactSha256: string,
  ): Promise<DurableUnifiedModuleRelease> {
    const lockfilePath = process.env.VIBRESS_TRUSTED_PLUGIN_LOCKFILE?.trim();
    if (!lockfilePath)
      throw new Error("UNIFIED_MODULE_TRUSTED_LOCKFILE_UNAVAILABLE");
    const signed =
      await readTrustedPluginLockfileWithVerification(lockfilePath);
    if (
      !signed.signatureVerified ||
      !signed.publicKeySha256 ||
      signed.lockfileSha256 !== expectedLockfileSha256
    ) {
      throw new Error("UNIFIED_MODULE_SIGNED_RELEASE_CHANGED");
    }
    const preflight = await verifyTrustedPluginReleaseSnapshot(lockfilePath);
    if (preflight.signedLockfileSha256 !== signed.lockfileSha256) {
      throw new Error("UNIFIED_MODULE_LOCKFILE_CHANGED_DURING_RECONCILIATION");
    }
    const approved = parseTrustedPluginLockfile(signed.lockfile).get(
      plugin.manifestId,
    );
    const artifact = preflight.releases.find(
      (release) => release.pluginId === plugin.manifestId,
    );
    if (
      !approved ||
      !approved.unifiedManifest ||
      !artifact ||
      artifact.sha256 !== actualArtifactSha256 ||
      approved.sha256 !== actualArtifactSha256
    ) {
      throw new Error("UNIFIED_MODULE_RELEASE_NOT_APPROVED");
    }
    const manifest = parseUnifiedModuleManifest(approved.unifiedManifest);
    const canonicalManifest = JSON.stringify(manifest);
    const manifestSha256 = createHash("sha256")
      .update(canonicalManifest)
      .digest("hex");
    const approvalDigest = createHash("sha256")
      .update(
        JSON.stringify([
          approved.manifest,
          approved.unifiedManifest ?? null,
          approved.sha256,
          approved.storageModels,
          approved.publicReadModels ?? [],
          approved.memberReadModels ?? [],
          approved.adminUiAssets,
          approved.release ?? null,
        ]),
      )
      .digest("hex");
    const approvalId = `${approved.manifest.id}@${approved.manifest.version}:${approvalDigest}`;
    const releaseId = `${manifest.id}@${manifest.version}:${actualArtifactSha256}`;
    const compatibilityEvidence = {
      hostVersion: PLATFORM_KERNEL_VERSION,
      sdkVersion: SDK_VERSION,
      platformAbi: SDK_VERSION,
      schemaVersion: CANONICAL_SCHEMA_VERSION,
    } as const;
    const client = await this.pool.connect();
    let transaction = false;
    try {
      await client.query("BEGIN");
      transaction = true;
      const database = await client.query<{
        name: string;
        version: string;
        recovery: boolean;
      }>(
        "SELECT current_database() AS name,current_setting('server_version_num') AS version,pg_is_in_recovery() AS recovery",
      );
      const databaseRow = database.rows[0];
      if (!databaseRow || databaseRow.recovery) {
        throw new Error("UNIFIED_MODULE_WRITABLE_DATABASE_REQUIRED");
      }
      const owner = await verifyUnifiedModuleInstallationOwner({
        ...deployment,
        client,
      });
      const activeRollout = deployment.rolloutWindow;
      if (activeRollout) {
        const rolloutLock = await client.query<{
          id: string;
          from_artifact_digest: string;
          to_artifact_digest: string;
          from_lockfile_sha256: string;
          to_lockfile_sha256: string;
        }>(
          `SELECT id, from_artifact_digest, to_artifact_digest,
                  from_lockfile_sha256, to_lockfile_sha256
             FROM public.platform_deployment_rollout_windows
            WHERE id=$1 AND installation_id=$2 AND application_id=$3
              AND environment=$4 AND state='rolling' AND expires_at > now()
            FOR SHARE`,
          [
            activeRollout.id,
            owner.installationId,
            owner.applicationId,
            deployment.environment,
          ],
        );
        const lockedWindow = rolloutLock.rows[0];
        if (!lockedWindow) {
          throw new Error("UNIFIED_MODULE_ROLLOUT_WINDOW_CLOSED");
        }
        if (
          signed.lockfileSha256 !== lockedWindow.from_lockfile_sha256 &&
          signed.lockfileSha256 !== lockedWindow.to_lockfile_sha256
        ) {
          throw new Error("UNIFIED_MODULE_ROLLOUT_LOCKFILE_MISMATCH");
        }
      }
      const allowedDigests = activeRollout
        ? [activeRollout.fromArtifactDigest, activeRollout.toArtifactDigest]
        : [deployment.artifactDigest];
      const lockedInstallation = await client.query(
        `SELECT id FROM public.platform_installations
          WHERE id=$1 AND application_id=$2 AND environment=$3 AND artifact_digest = ANY($4::text[]) FOR SHARE`,
        [
          owner.installationId,
          owner.applicationId,
          deployment.environment,
          allowedDigests,
        ],
      );
      if (lockedInstallation.rowCount !== 1) {
        throw new Error("UNIFIED_MODULE_INSTALLATION_OWNER_CHANGED");
      }
      await client
        .query(
          `SELECT application_id FROM public.platform_application_registrations
          WHERE application_id=$1 AND manifest_digest=$2 FOR SHARE`,
          [owner.applicationId, owner.applicationManifestDigest],
        )
        .then((result) => {
          if (result.rowCount !== 1)
            throw new Error("UNIFIED_MODULE_APPLICATION_OWNER_CHANGED");
        });
      const binding = await client.query<{
        state: string;
        installation_id: string;
        application_id: string;
      }>(
        `SELECT state,installation_id,application_id
           FROM public.plugin_unified_module_installations WHERE plugin_id=$1 FOR SHARE`,
        [plugin.id],
      );
      const registration = await client.query<Record<string, unknown>>(
        `SELECT id,manifest_id,name,version,vibress_api_version,description,entrypoint,
                capabilities,hooks,settings_schema FROM public.plugins WHERE id=$1 FOR SHARE`,
        [plugin.id],
      );
      const state = await client.query<Record<string, unknown>>(
        `SELECT plugin_id,installation_id,application_id,approval_revision::text AS approval_revision,
                state,release_id,module_id,module_version,canonical_manifest,manifest_sha256,
                artifact_sha256,signed_lockfile_sha256,signer_sha256,approval_id,
                compatibility_evidence,reconciliation_sha256,reconciled_at
           FROM public.plugin_unified_module_release_state WHERE plugin_id=$1 FOR SHARE`,
        [plugin.id],
      );
      const audit = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.plugin_unified_module_release_audit
          WHERE plugin_id=$1 ORDER BY approval_revision DESC LIMIT 1`,
        [plugin.id],
      );
      const bound = binding.rows[0];
      const stored = state.rows[0];
      const registered = registration.rows[0];
      const lastAudit = audit.rows[0];
      if (
        !bound ||
        bound.state !== "active" ||
        bound.installation_id !== owner.installationId ||
        bound.application_id !== owner.applicationId
      ) {
        throw new Error("UNIFIED_MODULE_INSTALLATION_BINDING_UNAVAILABLE");
      }
      if (!stored || stored.state !== "approved" || !registered || !lastAudit) {
        throw new Error("UNIFIED_MODULE_APPROVAL_UNAVAILABLE");
      }
      const currentManifest = validateManifest({
        id: registered.manifest_id,
        name: registered.name,
        version: registered.version,
        vibressApiVersion: registered.vibress_api_version,
        description: registered.description ?? undefined,
        entrypoint: registered.entrypoint,
        capabilities: registered.capabilities,
        hooks: registered.hooks,
        settingsSchema: registered.settings_schema,
      });
      const currentState = {
        plugin_id: plugin.id,
        installation_id: owner.installationId,
        application_id: owner.applicationId,
        state: "approved",
        release_id: releaseId,
        module_id: manifest.id,
        module_version: manifest.version,
        canonical_manifest: canonicalManifest,
        manifest_sha256: manifestSha256,
        artifact_sha256: actualArtifactSha256,
        signed_lockfile_sha256: signed.lockfileSha256,
        signer_sha256: signed.publicKeySha256,
        approval_id: approvalId,
        compatibility_evidence: compatibilityEvidence,
      };
      const isRollingDrainingFromReplica =
        activeRollout !== undefined &&
        signed.lockfileSha256 === activeRollout.fromLockfileSha256 &&
        stored.signed_lockfile_sha256 === activeRollout.toLockfileSha256;
      const effectiveStored = isRollingDrainingFromReplica
        ? (
            await client.query<Record<string, unknown>>(
              `SELECT plugin_id,installation_id,application_id,approval_revision::text AS approval_revision,
                      state,release_id,$3::text AS module_id,$4::text AS module_version,
                      $5::text AS canonical_manifest,
                      manifest_sha256,artifact_sha256,signed_lockfile_sha256,signer_sha256,
                      approval_id,$6::jsonb AS compatibility_evidence,
                      recorded_at AS reconciled_at,reconciliation_sha256
                 FROM public.plugin_unified_module_release_audit
                WHERE plugin_id=$1 AND signed_lockfile_sha256=$2 AND state='approved'
                ORDER BY approval_revision DESC LIMIT 1`,
              [
                plugin.id,
                activeRollout!.fromLockfileSha256,
                manifest.id,
                manifest.version,
                canonicalManifest,
                JSON.stringify(compatibilityEvidence),
              ],
            )
          ).rows[0]
        : stored;
      if (!effectiveStored) {
        throw new Error("UNIFIED_MODULE_APPROVAL_UNAVAILABLE");
      }
      const storedCompatibility =
        typeof effectiveStored.compatibility_evidence === "string"
          ? (JSON.parse(effectiveStored.compatibility_evidence) as unknown)
          : effectiveStored.compatibility_evidence;
      const stateMatches = Object.entries(currentState).every(
        ([key, value]) =>
          isDeepStrictEqual(effectiveStored[key], value) ||
          (key === "compatibility_evidence" &&
            isDeepStrictEqual(storedCompatibility, value)),
      );
      const registeredMatches = isRollingDrainingFromReplica
        ? currentManifest.id === plugin.manifestId &&
          currentManifest.id === approved.manifest.id
        : isDeepStrictEqual(currentManifest, approved.manifest) &&
          currentManifest.id === plugin.manifestId &&
          currentManifest.name === plugin.name &&
          currentManifest.version === plugin.version &&
          currentManifest.vibressApiVersion === plugin.vibressApiVersion &&
          currentManifest.entrypoint === plugin.entrypoint &&
          isDeepStrictEqual(currentManifest.capabilities, plugin.capabilities) &&
          isDeepStrictEqual(currentManifest.hooks, plugin.hooks) &&
          isDeepStrictEqual(
            currentManifest.settingsSchema,
            plugin.settingsSchema,
          );
      const auditMatches = isRollingDrainingFromReplica
        ? lastAudit.plugin_id === plugin.id &&
          lastAudit.state === "approved" &&
          effectiveStored.reconciliation_sha256 !== undefined
        : lastAudit.plugin_id === plugin.id &&
          String(lastAudit.approval_revision) ===
            String(stored.approval_revision) &&
          lastAudit.installation_id === owner.installationId &&
          lastAudit.application_id === owner.applicationId &&
          lastAudit.state === "approved" &&
          lastAudit.release_id === releaseId &&
          lastAudit.manifest_sha256 === manifestSha256 &&
          lastAudit.artifact_sha256 === actualArtifactSha256 &&
          lastAudit.signed_lockfile_sha256 === signed.lockfileSha256 &&
          lastAudit.signer_sha256 === signed.publicKeySha256 &&
          lastAudit.approval_id === approvalId &&
          lastAudit.reconciliation_sha256 === stored.reconciliation_sha256;
      if (
        !stateMatches ||
        !registeredMatches ||
        !auditMatches ||
        !Number.isSafeInteger(Number(stored.approval_revision)) ||
        Number(stored.approval_revision) < 1
      ) {
        throw new Error("UNIFIED_MODULE_PERSISTED_RELEASE_DISAGREEMENT");
      }
      const revision = Number(stored.approval_revision);
      const reconciledAt =
        stored.reconciled_at instanceof Date
          ? stored.reconciled_at
          : new Date(String(stored.reconciled_at));
      const result: DurableUnifiedModuleRelease = {
        pluginId: plugin.id,
        installationId: owner.installationId,
        applicationId: owner.applicationId,
        approvalRevision: revision,
        state: "approved",
        releaseId,
        moduleId: manifest.id,
        moduleVersion: manifest.version,
        canonicalManifest,
        manifestSha256,
        artifactSha256: actualArtifactSha256,
        signedLockfileSha256: signed.lockfileSha256,
        signerSha256: signed.publicKeySha256,
        approvalId,
        compatibilityEvidence,
        reconciledAt,
        reconciliationSha256: String(stored.reconciliation_sha256),
      };
      await client.query("COMMIT");
      transaction = false;
      return result;
    } catch (error) {
      if (transaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async persistReconciliation(
    pluginId: string,
    deployment: UnifiedModuleDeploymentConfig,
  ): Promise<DurableUnifiedModuleRelease> {
    const lockfilePath = process.env.VIBRESS_TRUSTED_PLUGIN_LOCKFILE?.trim();
    if (!lockfilePath)
      throw new Error("UNIFIED_MODULE_TRUSTED_LOCKFILE_UNAVAILABLE");
    const signed =
      await readTrustedPluginLockfileWithVerification(lockfilePath);
    if (!signed.signatureVerified || !signed.publicKeySha256) {
      throw new Error("UNIFIED_MODULE_SIGNATURE_REQUIRED");
    }
    const preflight = await verifyTrustedPluginReleaseSnapshot(lockfilePath);
    if (preflight.signedLockfileSha256 !== signed.lockfileSha256) {
      throw new Error("UNIFIED_MODULE_LOCKFILE_CHANGED_DURING_RECONCILIATION");
    }
    const registeredPlugin = await this.pool.query<{ manifest_id: string }>(
      "SELECT manifest_id FROM public.plugins WHERE id=$1",
      [pluginId],
    );
    const manifestId = registeredPlugin.rows[0]?.manifest_id;
    if (!manifestId)
      throw new Error("UNIFIED_MODULE_PLUGIN_REGISTRATION_MISSING");
    const approved = parseTrustedPluginLockfile(signed.lockfile).get(
      manifestId,
    );
    const artifact = preflight.releases.find(
      (release) => release.pluginId === manifestId,
    );
    if (
      !approved ||
      approved.unifiedManifest === undefined ||
      !artifact ||
      artifact.sha256 !== approved.sha256
    ) {
      throw new Error("UNIFIED_MODULE_RELEASE_NOT_APPROVED");
    }
    const manifest = parseUnifiedModuleManifest(approved.unifiedManifest);
    if (manifest.manifestVersion !== 2)
      throw new Error("UNIFIED_MODULE_V2_REQUIRED");
    const canonicalManifest = JSON.stringify(manifest);
    const manifestSha256 = createHash("sha256")
      .update(canonicalManifest)
      .digest("hex");
    const approvalDigest = createHash("sha256")
      .update(
        JSON.stringify([
          approved.manifest,
          approved.unifiedManifest ?? null,
          approved.sha256,
          approved.storageModels,
          approved.publicReadModels ?? [],
          approved.memberReadModels ?? [],
          approved.adminUiAssets,
          approved.release ?? null,
        ]),
      )
      .digest("hex");
    const verified = {
      manifestSha256,
      artifactSha256: approved.sha256,
      signedLockfileSha256: signed.lockfileSha256,
      signerSha256: signed.publicKeySha256,
      approvalId: `${approved.manifest.id}@${approved.manifest.version}:${approvalDigest}`,
    };
    requireDigest(verified.manifestSha256, "manifest_digest");
    requireDigest(verified.artifactSha256, "artifact_digest");
    requireDigest(verified.signedLockfileSha256, "lockfile_digest");
    requireDigest(verified.signerSha256, "signer_digest");
    const compatibilityEvidence = {
      hostVersion: PLATFORM_KERNEL_VERSION,
      sdkVersion: SDK_VERSION,
      platformAbi: SDK_VERSION,
      schemaVersion: CANONICAL_SCHEMA_VERSION,
    } as const;
    const releaseId = `${manifest.id}@${manifest.version}:${verified.artifactSha256}`;
    const reconciledAt = new Date();
    const client = await this.pool.connect();
    let transaction = false;
    try {
      await client.query("BEGIN");
      transaction = true;
      const owner = await verifyUnifiedModuleInstallationOwner({
        ...deployment,
        client,
      });
      const binding = await client.query<{
        state: string;
        installation_id: string;
        application_id: string;
      }>(
        `SELECT state,installation_id,application_id
           FROM public.plugin_unified_module_installations
          WHERE plugin_id=$1 FOR UPDATE`,
        [pluginId],
      );
      const bound = binding.rows[0];
      if (
        !bound ||
        bound.state !== "active" ||
        bound.installation_id !== owner.installationId ||
        bound.application_id !== owner.applicationId
      ) {
        throw new Error("UNIFIED_MODULE_INSTALLATION_BINDING_UNAVAILABLE");
      }
      const plugin = await client.query<{
        id: string;
        manifest_id: string;
        name: string;
        version: string;
        vibress_api_version: string;
        description: string | null;
        entrypoint: string;
        capabilities: unknown;
        hooks: unknown;
        settings_schema: unknown;
      }>(
        `SELECT id,manifest_id,name,version,vibress_api_version,description,entrypoint,
                 capabilities,hooks,settings_schema FROM public.plugins WHERE id=$1 FOR SHARE`,
        [pluginId],
      );
      const row = plugin.rows[0];
      if (!row) throw new Error("UNIFIED_MODULE_PLUGIN_REGISTRATION_MISSING");
      const registered = validateManifest({
        id: row.manifest_id,
        name: row.name,
        version: row.version,
        vibressApiVersion: row.vibress_api_version,
        description: row.description ?? undefined,
        entrypoint: row.entrypoint,
        capabilities: row.capabilities,
        hooks: row.hooks,
        settingsSchema: row.settings_schema,
      });
      if (!isDeepStrictEqual(registered, approved.manifest)) {
        throw new Error("UNIFIED_MODULE_PLUGIN_RELEASE_MISMATCH");
      }
      const previous = await client.query<{
        approval_revision: string;
        state: "approved" | "revoked";
        approval_id: string;
      }>(
        `SELECT approval_revision::text AS approval_revision,state,approval_id
            FROM public.plugin_unified_module_release_state
           WHERE plugin_id=$1 FOR UPDATE`,
        [pluginId],
      );
      const old = previous.rows[0];
      if (old?.state === "revoked" && old.approval_id === verified.approvalId) {
        throw new Error("UNIFIED_MODULE_APPROVAL_REVOKED");
      }
      const currentRevision = Number(old?.approval_revision ?? 0);
      if (!Number.isSafeInteger(currentRevision) || currentRevision < 0) {
        throw new Error("UNIFIED_MODULE_APPROVAL_REVISION_INVALID");
      }
      const approvalRevision = currentRevision + 1;
      const reconciliationSha256 = createHash("sha256")
        .update(
          JSON.stringify([
            owner.installationId,
            owner.applicationId,
            pluginId,
            releaseId,
            verified.manifestSha256,
            verified.artifactSha256,
            verified.signedLockfileSha256,
            verified.signerSha256,
            verified.approvalId,
            compatibilityEvidence,
          ]),
        )
        .digest("hex");
      const values = [
        pluginId,
        owner.installationId,
        owner.applicationId,
        approvalRevision,
        releaseId,
        manifest.id,
        manifest.version,
        canonicalManifest,
        verified.manifestSha256,
        verified.artifactSha256,
        verified.signedLockfileSha256,
        verified.signerSha256,
        verified.approvalId,
        JSON.stringify(compatibilityEvidence),
        reconciledAt,
        reconciliationSha256,
      ];
      if (old) {
        const updated = await client.query(
          `UPDATE public.plugin_unified_module_release_state
              SET approval_revision=$4,state='approved',release_id=$5,module_id=$6,module_version=$7,
                  canonical_manifest=$8,manifest_sha256=$9,artifact_sha256=$10,
                  signed_lockfile_sha256=$11,signer_sha256=$12,approval_id=$13,
                  compatibility_evidence=$14::jsonb,reconciled_at=$15,
                  reconciliation_sha256=$16,updated_at=clock_timestamp()
            WHERE plugin_id=$1 AND installation_id=$2 AND application_id=$3
              AND approval_revision=$17`,
          [...values, old.approval_revision],
        );
        if (updated.rowCount !== 1)
          throw new Error("UNIFIED_MODULE_RELEASE_CONCURRENT_CHANGE");
      } else {
        await client.query(
          `INSERT INTO public.plugin_unified_module_release_state
             (plugin_id,installation_id,application_id,approval_revision,state,release_id,module_id,
              module_version,canonical_manifest,manifest_sha256,artifact_sha256,signed_lockfile_sha256,
              signer_sha256,approval_id,compatibility_evidence,reconciled_at,reconciliation_sha256,updated_at)
           VALUES ($1,$2,$3,$4,'approved',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,clock_timestamp())`,
          values,
        );
      }
      const stored = await client.query<
        Omit<DurableUnifiedModuleRelease, "approvalRevision"> & {
          approvalRevision: string;
        }
      >(
        `SELECT plugin_id AS "pluginId",installation_id AS "installationId",
                application_id AS "applicationId",approval_revision::text AS "approvalRevision",state,
                release_id AS "releaseId",module_id AS "moduleId",module_version AS "moduleVersion",
                canonical_manifest AS "canonicalManifest",manifest_sha256 AS "manifestSha256",
                artifact_sha256 AS "artifactSha256",signed_lockfile_sha256 AS "signedLockfileSha256",
                signer_sha256 AS "signerSha256",approval_id AS "approvalId",
                compatibility_evidence AS "compatibilityEvidence",reconciled_at AS "reconciledAt",
                reconciliation_sha256 AS "reconciliationSha256"
           FROM public.plugin_unified_module_release_state WHERE plugin_id=$1`,
        [pluginId],
      );
      const result = stored.rows[0];
      if (!result)
        throw new Error("UNIFIED_MODULE_RECONCILIATION_NOT_PERSISTED");
      const storedRevision = Number(result.approvalRevision);
      if (!Number.isSafeInteger(storedRevision) || storedRevision < 1) {
        throw new Error("UNIFIED_MODULE_APPROVAL_REVISION_INVALID");
      }
      await client.query("COMMIT");
      transaction = false;
      return { ...result, approvalRevision: storedRevision };
    } catch (error) {
      if (transaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async startRolloutWindow(input: {
    readonly id: string;
    readonly deployment: UnifiedModuleDeploymentConfig;
    readonly fromArtifactDigest: string;
    readonly toArtifactDigest: string;
    readonly fromLockfileSha256: string;
    readonly toLockfileSha256: string;
    readonly ttlSeconds?: number | undefined;
    readonly startedBy: string;
  }): Promise<void> {
    requireDigest(input.fromArtifactDigest, "from_artifact_digest");
    requireDigest(input.toArtifactDigest, "to_artifact_digest");
    requireDigest(input.fromLockfileSha256, "from_lockfile_sha256");
    requireDigest(input.toLockfileSha256, "to_lockfile_sha256");
    const ttlSeconds = Math.max(30, Math.min(86_400, input.ttlSeconds ?? 1800));
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const owner = await verifyUnifiedModuleInstallationOwner({
        ...input.deployment,
        client,
      });
      await client.query(
        `INSERT INTO public.platform_deployment_rollout_windows
           (id, application_id, installation_id, environment,
            from_artifact_digest, to_artifact_digest,
            from_lockfile_sha256, to_lockfile_sha256,
            state, started_by, started_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'rolling',$9,clock_timestamp(),clock_timestamp() + ($10::int * interval '1 second'))`,
        [
          input.id,
          owner.applicationId,
          owner.installationId,
          owner.environment,
          input.fromArtifactDigest,
          input.toArtifactDigest,
          input.fromLockfileSha256,
          input.toLockfileSha256,
          input.startedBy,
          ttlSeconds,
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async closeRolloutWindow(
    id: string,
    state: "completed" | "aborted",
    closedBy: string,
  ): Promise<void> {
    const updated = await this.pool.query(
      `UPDATE public.platform_deployment_rollout_windows
          SET state=$2, closed_by=$3, closed_at=clock_timestamp()
        WHERE id=$1 AND state='rolling'`,
      [id, state, closedBy],
    );
    if (updated.rowCount !== 1) {
      throw new Error("UNIFIED_MODULE_ROLLOUT_WINDOW_NOT_OPEN");
    }
  }

  async retireInstallationBinding(
    pluginId: string,
    deployment: UnifiedModuleDeploymentConfig,
    actor: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const owner = await verifyUnifiedModuleInstallationOwner({
        ...deployment,
        client,
      });
      const updatedBinding = await client.query(
        `UPDATE public.plugin_unified_module_installations
            SET state='revoked'
          WHERE plugin_id=$1 AND installation_id=$2 AND application_id=$3 AND state='active'`,
        [pluginId, owner.installationId, owner.applicationId],
      );
      if (updatedBinding.rowCount !== 1) {
        throw new Error("UNIFIED_MODULE_INSTALLATION_BINDING_UNAVAILABLE");
      }
      await client.query(
        `UPDATE public.plugin_unified_module_release_state
            SET approval_revision=approval_revision+1, state='revoked', updated_at=clock_timestamp()
          WHERE plugin_id=$1 AND installation_id=$2 AND application_id=$3 AND state='approved'`,
        [pluginId, owner.installationId, owner.applicationId],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
