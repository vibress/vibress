import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModuleSolveError, type ModuleSolveErrorCode } from "@vibress/plugin-core";
import { PLATFORM_KERNEL_VERSION } from "@vibress/platform-kernel";
import { SDK_VERSION, type PluginManifest } from "@vibress/plugin-sdk";
import { CANONICAL_SCHEMA_VERSION } from "@vibress/schema-engine";
import { verifyTrustedPluginRelease } from "../src/application/operator-release-preflight";
import { verifyTrustedUnifiedModuleCompatibility } from "../src/application/unified-module-admission";
import {
  parseTrustedPluginLockfile,
  TrustedExternalPluginHost,
} from "../src/application/trusted-external-plugin-host";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const plugin = (id: string, version = "1.2.0"): PluginManifest => ({
  id,
  name: id,
  version,
  vibressApiVersion: SDK_VERSION,
  entrypoint: "dist/index.mjs",
  capabilities: [],
});

const unified = (id: string, version = "1.2.0", overrides: Record<string, unknown> = {}) => ({
  manifestVersion: 2,
  id,
  name: id,
  version,
  apiVersion: `^${SDK_VERSION}`,
  entrypoint: "dist/index.mjs",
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
    schema: { minimum: CANONICAL_SCHEMA_VERSION, maximum: CANONICAL_SCHEMA_VERSION },
  },
  ...overrides,
});

const pin = (id: string, version = "1.2.0", module = unified(id, version)) => ({
  manifest: plugin(id, version),
  sha256: "a".repeat(64),
  unifiedManifest: module,
});

function expectSolveCode(run: () => unknown, code: ModuleSolveErrorCode): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ModuleSolveError);
  expect(caught).toMatchObject({ code });
}

describe("trusted unified-module compatibility admission", () => {
  it("uses authoritative platform, SDK, ABI and schema versions", () => {
    expect(() => verifyTrustedUnifiedModuleCompatibility([{
      manifest: plugin("compatible"),
      unifiedManifest: unified("compatible"),
    }])).not.toThrow();
  });

  it.each([
    ["host", { host: "^99.0.0" }, "HOST_MISMATCH"],
    ["SDK", { sdk: "^99.0.0" }, "SDK_MISMATCH"],
    ["ABI", { apiVersion: "^99.0.0" }, "ABI_MISMATCH"],
    ["schema", { schema: { minimum: CANONICAL_SCHEMA_VERSION + 1, maximum: CANONICAL_SCHEMA_VERSION + 2 } }, "SCHEMA_MISMATCH"],
  ] as const)("denies incompatible %s requirements", (_dimension, compatibility, code) => {
    const module = unified("incompatible", "1.2.0", {
      ...(Object.hasOwn(compatibility, "apiVersion")
        ? { apiVersion: compatibility.apiVersion }
        : { compatibility: { ...unified("incompatible").compatibility, ...compatibility } }),
    });
    expectSolveCode(() => verifyTrustedUnifiedModuleCompatibility([{
      manifest: plugin("incompatible"), unifiedManifest: module,
    }]), code);
  });

  it("fails closed on absent compatibility evidence and fabricated runtime claims", () => {
    expect(() => verifyTrustedUnifiedModuleCompatibility([{
      manifest: plugin("missing-evidence"),
      unifiedManifest: { ...unified("missing-evidence"), compatibility: undefined },
    }])).toThrow();
    expect(() => verifyTrustedUnifiedModuleCompatibility([{
      manifest: plugin("fabricated"),
      unifiedManifest: { ...unified("fabricated"), runtimeVersions: { host: "99.0.0" } },
    }])).toThrow();
  });

  it("solves direct and transitive plugin dependencies deterministically", () => {
    const app = unified("app", "1.0.0", {
      dependencies: [{ id: "middle", version: "^1.0.0" }],
    });
    const middle = unified("middle", "1.0.0", {
      dependencies: [{ id: "core", version: "^2.0.0" }],
    });
    const core = unified("core", "1.5.0");
    expectSolveCode(() => verifyTrustedUnifiedModuleCompatibility([
      { manifest: plugin("app", "1.0.0"), unifiedManifest: app },
      { manifest: plugin("middle", "1.0.0"), unifiedManifest: middle },
      { manifest: plugin("core", "1.5.0"), unifiedManifest: core },
    ]), "VERSION_MISMATCH");

    const compatibleMiddle = unified("middle", "1.0.0", {
      dependencies: [{ id: "core", version: "^1.0.0" }],
    });
    const pins = [
      { manifest: plugin("app", "1.0.0"), unifiedManifest: app },
      { manifest: plugin("middle", "1.0.0"), unifiedManifest: compatibleMiddle },
      { manifest: plugin("core", "1.5.0"), unifiedManifest: core },
    ];
    expect(() => verifyTrustedUnifiedModuleCompatibility(pins)).not.toThrow();
    expect(() => verifyTrustedUnifiedModuleCompatibility([...pins].reverse())).not.toThrow();
  });

  it("preserves legacy plugin manifests without imposing unified requirements", () => {
    expect(() => parseTrustedPluginLockfile({
      schemaVersion: 1,
      plugins: [{ manifest: plugin("legacy", "legacy-release"), sha256: "b".repeat(64) }],
    })).not.toThrow();
  });

  it("resolves a unified dependency against a compatible legacy plugin version", () => {
    const app = unified("app", "1.0.0", {
      dependencies: [{ id: "legacy", version: "^1.0.0" }],
    });
    expect(() => verifyTrustedUnifiedModuleCompatibility([
      { manifest: plugin("app", "1.0.0"), unifiedManifest: app },
      { manifest: plugin("legacy", "1.5.0") },
    ])).not.toThrow();
    expect(() => verifyTrustedUnifiedModuleCompatibility([
      { manifest: plugin("app", "1.0.0"), unifiedManifest: app },
      { manifest: plugin("legacy", "legacy-release") },
    ])).toThrow();
  });

  it("detects conflicts with installed legacy plugins", () => {
    const app = unified("app", "1.0.0", { conflictsWith: ["legacy"] });
    expect(() => verifyTrustedUnifiedModuleCompatibility([
      { manifest: plugin("app", "1.0.0"), unifiedManifest: app },
      { manifest: plugin("legacy", "1.0.0") },
    ])).toThrow();
  });

  it("denies an incompatible module at trusted release preflight", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "vibress-unified-admission-"));
    dirs.push(directory);
    const lockfile = path.join(directory, "trusted-plugins.json");
    await writeFile(lockfile, JSON.stringify({
      schemaVersion: 1,
      plugins: [pin("denied", "1.0.0", unified("denied", "1.0.0", {
        compatibility: { host: "^99.0.0", sdk: `^${SDK_VERSION}`, schema: {
          minimum: CANONICAL_SCHEMA_VERSION, maximum: CANONICAL_SCHEMA_VERSION,
        } },
      }))],
    }));
    await expect(verifyTrustedPluginRelease(lockfile)).rejects.toThrow(
      expect.objectContaining({ code: "HOST_MISMATCH" }),
    );
  });

  it("requires operator signature for strict unified module admission and execution", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "vibress-unified-signature-"));
    dirs.push(directory);
    const lockfile = path.join(directory, "trusted-plugins.json");
    await writeFile(lockfile, JSON.stringify({ schemaVersion: 1, plugins: [pin("unsigned")] }));
    await expect(verifyTrustedPluginRelease(lockfile)).rejects.toThrow("UNIFIED_MODULE_SIGNATURE_REQUIRED");
    const host = new TrustedExternalPluginHost(lockfile);
    await expect(host.loadModule({
      id: "plugin-row",
      manifestId: "unsigned",
      name: "unsigned",
      version: "1.2.0",
      vibressApiVersion: SDK_VERSION,
      description: null,
      entrypoint: "dist/index.mjs",
      capabilities: [],
      hooks: [],
      settingsSchema: {},
      status: "registered",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    })).rejects.toMatchObject({ code: "UNIFIED_MODULE_SIGNATURE_REQUIRED" });
  });
});
