import { Plugin, PluginHost, type ApprovedPluginPhysicalModel, type OperatorTrustedReleaseSummary } from "@vibress/plugins";
import { validateManifest, type PluginManifest, type PluginModule } from "@vibress/plugin-sdk";
import { isDeepStrictEqual } from "node:util";
import {
  manifest as contentMetricsManifest,
  plugin as contentMetricsPlugin,
} from "./official/example-plugin";
import { TrustedExternalPluginHost } from "./trusted-external-plugin-host";
import { verifyOperatorReleaseAdmission, verifyTrustedPluginRelease } from "@vibress/plugins";

/**
 * Trusted plugin host: loads only bundled, controlled-source plugins.
 * Operator-vetted ESM modules may be loaded through a separately pinned lockfile.
 * No runtime npm install, no remote code, no arbitrary uploaded packages.
 */
export class BundledPluginHost implements PluginHost {
  private readonly external: TrustedExternalPluginHost;
  private readonly registry = new Map<string, { manifest: unknown; module: PluginModule }>([
    ["vibress-content-metrics", {
      manifest: contentMetricsManifest,
      module: contentMetricsPlugin,
    }],
  ]);

  constructor(external?: TrustedExternalPluginHost | string) {
    if (external instanceof TrustedExternalPluginHost) {
      this.external = external;
    } else if (typeof external === "string") {
      this.external = new TrustedExternalPluginHost(external);
    } else {
      this.external = new TrustedExternalPluginHost();
    }
  }

  requiresPublicationEnablement(plugin: Plugin): boolean {
    return !this.registry.has(plugin.manifestId);
  }

  async getOperatorManifests(): Promise<PluginManifest[]> {
    return this.external.listTrustedManifests();
  }

  async getOperatorManifestCatalog(): Promise<Array<{
    manifest: PluginManifest;
    signatureVerified: boolean;
    approvalId?: string;
    release?: OperatorTrustedReleaseSummary;
  }>> {
    return this.external.listTrustedCatalog();
  }

  async verifyOperatorRegistration(): Promise<void> {
    const lockfile = this.external.getOperatorLockfilePath();
    if (!lockfile) throw new Error("Trusted plugin lockfile is unavailable");
    if (process.env.VIBRESS_TRUSTED_PLUGIN_ADMISSION_POLICY === "strict") {
      // A verified file digest alone is not sufficient for an opted-in strict
      // production deployment. Recheck the independently pinned lockfile,
      // Ed25519 signer and reviewed evidence at the registration boundary.
      const expected = process.env.VIBRESS_TRUSTED_PLUGIN_EXPECTED_LOCKFILE_SHA256;
      if (!expected) throw new Error("OPERATOR_RELEASE_PIN_REQUIRED");
      await verifyOperatorReleaseAdmission(lockfile, expected);
      return;
    }
    // Preserve the legacy operator-approved profile outside strict mode.
    await verifyTrustedPluginRelease(lockfile);
  }

  async getOperatorAdminFingerprints(): Promise<ReadonlyMap<string, string>> {
    return this.external.listTrustedFingerprints();
  }

  async authorizeRegistration(manifest: PluginManifest, expectedReleaseId?: string): Promise<void> {
    const builtin = this.registry.get(manifest.id);
    if (builtin) {
      const builtinManifest = validateManifest(builtin.manifest);
      if (manifest.description === undefined) {
        manifest.description = builtinManifest.description;
      }
      if (manifest.hooks === undefined) {
        manifest.hooks = builtinManifest.hooks ? [...builtinManifest.hooks] : undefined;
      }
      if (!isDeepStrictEqual(builtinManifest, manifest)) {
        throw new Error("Bundled plugin manifest differs from installed module");
      }
      return;
    }
    const approved = (await this.external.listTrustedCatalog())
      .find((entry) => entry.manifest.id === manifest.id);
    if (!approved || !isDeepStrictEqual(approved.manifest, manifest) ||
        (expectedReleaseId !== undefined && approved.approvalId !== expectedReleaseId)) {
      throw new Error("Plugin manifest is not operator approved");
    }
  }

  async getApprovedStorageModels(plugin: Plugin): Promise<readonly ApprovedPluginPhysicalModel[]> {
    // Official v1 modules are intentionally not publication-storage enabled.
    if (this.registry.has(plugin.manifestId)) return [];
    return this.external.getApprovedStorageModels(plugin);
  }

  async readApprovedAdminUiAsset(plugin: Plugin, viewId: string): Promise<string | null> {
    // Bundled v1 plugins never gain the external asset admission path.
    if (this.registry.has(plugin.manifestId)) return null;
    return this.external.readApprovedAdminUiAsset(plugin, viewId);
  }

  async loadModule(plugin: Plugin, expectedReleaseKey?: string): Promise<PluginModule | null> {
    const entry = this.registry.get(plugin.manifestId);
    if (entry) return entry.module;
    return this.external.loadModule(plugin, expectedReleaseKey);
  }

  async verifyExecutionAdmission(plugin: Plugin, module: PluginModule): Promise<void> {
    if (this.registry.has(plugin.manifestId)) return;
    return this.external.verifyExecutionAdmission(plugin, module);
  }
}
