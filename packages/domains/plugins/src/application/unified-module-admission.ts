import {
  ModuleSolveError,
  parseUnifiedModuleManifest,
  solveModuleGraph,
  type UnifiedModuleManifest,
} from "@vibress/plugin-core";
import { PLATFORM_KERNEL_VERSION } from "@vibress/platform-kernel";
import { CANONICAL_SCHEMA_VERSION } from "@vibress/schema-engine";
import { SDK_VERSION, type PluginManifest } from "@vibress/plugin-sdk";

export interface TrustedPluginModulePin {
  readonly manifest: PluginManifest;
  readonly unifiedManifest?: unknown;
}

/** Runtime versions are sourced from platform packages, never caller input. */
export function verifyTrustedUnifiedModuleCompatibility(
  pins: readonly TrustedPluginModulePin[],
): void {
  const unified = new Map<string, UnifiedModuleManifest>();
  const installed = new Map(pins.map((pin) => [pin.manifest.id, pin.manifest]));

  for (const pin of pins) {
    if (pin.unifiedManifest === undefined) continue;
    const manifest = parseUnifiedModuleManifest(pin.unifiedManifest);
    if (manifest.manifestVersion !== 2) {
      throw new ModuleSolveError(
        "MISSING_COMPATIBILITY",
        `module ${manifest.id} must use manifestVersion 2 for strict admission`,
        manifest.id,
      );
    }
    if (manifest.id !== pin.manifest.id ||
        manifest.version !== pin.manifest.version ||
        manifest.entrypoint !== pin.manifest.entrypoint ||
        !manifest.provides.capabilities.every((capability) => pin.manifest.capabilities.includes(capability)) ||
        pin.manifest.capabilities.some((capability) => !manifest.provides.capabilities.includes(capability))) {
      throw new ModuleSolveError(
        "INVALID_MANIFEST",
        `unified and trusted plugin manifests differ for ${pin.manifest.id}`,
        pin.manifest.id,
      );
    }
    unified.set(manifest.id, manifest);
  }
  if (unified.size === 0) return;

  const graph = [...unified.values()];
  const graphIds = new Set(unified.keys());
  const referencedLegacyIds = new Set(
    graph.flatMap((manifest) => manifest.dependencies.map((dependency) => dependency.id))
      .filter((id) => installed.has(id) && !graphIds.has(id)),
  );
  for (const id of referencedLegacyIds) {
    const legacy = installed.get(id)!;
    graph.push({
      manifestVersion: 1,
      id: legacy.id,
      name: legacy.name,
      version: legacy.version,
      apiVersion: legacy.vibressApiVersion,
      entrypoint: legacy.entrypoint,
      dependencies: [],
      provides: { capabilities: legacy.capabilities, resources: [], apis: [], events: [] },
      requires: { capabilities: [], events: [] },
      permissions: [],
      jobs: [],
      admin: [],
      migrations: [],
      trustTier: "trusted",
    });
  }

  for (const manifest of graph) {
    if (manifest.manifestVersion !== 2) continue;
    const legacyConflict = (manifest.conflictsWith ?? []).find(
      (id) => installed.has(id) && !graphIds.has(id),
    );
    if (legacyConflict) {
      throw new ModuleSolveError(
        "CONFLICT",
        `module ${manifest.id} conflicts with ${legacyConflict}`,
        manifest.id,
      );
    }
  }

  solveModuleGraph({
    platformAbi: SDK_VERSION,
    runtimeCompatibility: {
      hostVersion: PLATFORM_KERNEL_VERSION,
      sdkVersion: SDK_VERSION,
      platformAbi: SDK_VERSION,
      schemaVersion: CANONICAL_SCHEMA_VERSION,
    },
    modules: graph,
  });
}
