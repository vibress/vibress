import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  planPlatformUpgrade,
  scaffoldApplicationTemplate,
  validateSdkPackagingGate,
} from "../app-platform-sdk";
import { cliInitApplication, cliUpgradeApplication } from "../cli";

describe("M07 DX, CLI templates, upgrade planner, and SDK packaging gate", () => {
  it("scaffolds minimal and CRM golden applications as complete, buildable templates using public contracts only", () => {
    const crm = scaffoldApplicationTemplate("crm", { id: "acme-crm", name: "Acme CRM" });
    expect(crm.files.map((f) => f.path)).toEqual([
      "vibress.app.json",
      "package.json",
      "tsconfig.json",
      "src/index.ts",
      "src/index.test.ts",
    ]);

    const manifest = JSON.parse(crm.files[0]!.content) as {
      manifestVersion: number;
      id: string;
      name: string;
      publicImportsOnly: boolean;
      resources: Array<{ id: string }>;
    };
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe("acme-crm");
    expect(manifest.name).toBe("Acme CRM");
    expect(manifest.publicImportsOnly).toBe(true);
    expect(crm.files[0]!.content).toContain("deal_value");

    const pkg = JSON.parse(
      crm.files.find((f) => f.path === "package.json")!.content,
    ) as {
      name: string;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(pkg.name).toBe("acme-crm");
    expect(pkg.dependencies).toEqual({
      "@vibress/plugin-sdk": "^1.0.0",
    });
    expect(pkg.scripts).toMatchObject({
      build: "tsc",
      typecheck: "tsc --noEmit",
      test: "vitest run",
    });

    const tsconfig = JSON.parse(
      crm.files.find((f) => f.path === "tsconfig.json")!.content,
    ) as {
      compilerOptions: { strict: boolean; noUncheckedIndexedAccess: boolean };
      exclude: string[];
    };
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.compilerOptions.noUncheckedIndexedAccess).toBe(true);
    expect(tsconfig.exclude).toContain("src/**/*.test.ts");

    const entry = crm.files.find((f) => f.path === "src/index.ts")!.content;
    expect(entry).not.toContain("@vibress/platform-kernel");
    expect(entry).toContain("defineApplication");
    expect(entry).toContain("defineAction");
    expect(entry).toContain("@vibress/plugin-sdk");
    expect(entry).toContain("/health");
    expect(entry).toContain("/crm/contacts");
    expect(entry).not.toContain("@vibress/database");

    const testFile = crm.files.find((f) => f.path === "src/index.test.ts")!.content;
    expect(testFile).not.toContain("@vibress/platform-kernel");
    expect(testFile).toContain("createApplication");
    expect(testFile).toContain("/crm/contacts");

    const minimal = scaffoldApplicationTemplate("minimal", {
      id: "acme-min",
      name: "Acme Minimal",
      abiVersion: "^1.2.0",
    });
    expect(minimal.files.map((f) => f.path)).toEqual([
      "vibress.app.json",
      "package.json",
      "tsconfig.json",
      "src/index.ts",
      "src/index.test.ts",
    ]);
    const minPkg = JSON.parse(
      minimal.files.find((f) => f.path === "package.json")!.content,
    ) as { dependencies: Record<string, string> };
    expect(minPkg.dependencies).toEqual({
      "@vibress/plugin-sdk": "^1.2.0",
    });
    expect(
      minimal.files.find((f) => f.path === "src/index.ts")!.content,
    ).toContain("/items");
  });

  it("rejects invalid application identifiers in scaffoldApplicationTemplate", () => {
    expect(() =>
      scaffoldApplicationTemplate("minimal", { id: "Invalid_ID", name: "Bad" }),
    ).toThrow(/invalid application id/);
  });

  it("plans minor upgrades cleanly and blocks unsupported major/downgrade/malformed jumps", () => {
    expect(planPlatformUpgrade({ fromAbi: "1.0.0", toAbi: "1.2.0", requiresMigration: true })).toMatchObject({
      compatible: true,
      steps: ["verify-manifest", "check-compatibility", "expand-schema", "backfill-if-authorized", "smoke-test"],
    });
    expect(planPlatformUpgrade({ fromAbi: "2.0.0", toAbi: "1.0.0", requiresMigration: false }).compatible).toBe(false);
    expect(planPlatformUpgrade({ fromAbi: "1.2.0", toAbi: "1.1.0", requiresMigration: false }).compatible).toBe(false);
    expect(planPlatformUpgrade({ fromAbi: "1.2.1", toAbi: "1.2.0", requiresMigration: false }).compatible).toBe(false);
    expect(planPlatformUpgrade({ fromAbi: "1.bad.0", toAbi: "1.2.0", requiresMigration: false }).compatible).toBe(false);
    expect(planPlatformUpgrade({ fromAbi: "1.0.0", toAbi: "1.2", requiresMigration: false }).compatible).toBe(false);
  });

  it("blocks package publication without A2/G6 authorization or resolved workspace deps", () => {
    const res = validateSdkPackagingGate({
      name: "@vibress/plugin-sdk",
      private: true,
      dependencies: { "@vibress/platform-kernel": "workspace:*" },
      publishAuthorized: false,
    });
    expect(res.publishable).toBe(false);
    expect(res.reasons.length).toBeGreaterThanOrEqual(2);
  });

  it("writes and upgrades an external CRM consumer outside the monorepo while preserving handwritten src files", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vibress-ext-crm-"));
    try {
      const files = cliInitApplication(dir, "crm", "ext-crm", "External CRM");
      expect(files).toHaveLength(5);
      const manifest = JSON.parse(readFileSync(path.join(dir, "vibress.app.json"), "utf8"));
      expect(manifest.publicImportsOnly).toBe(true);
      expect(manifest.resources.map((r: { id: string }) => r.id)).toEqual(["contacts", "deals"]);
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
      expect(pkg.dependencies).toEqual({ "@vibress/plugin-sdk": "^1.0.0" });
      const tsconfig = JSON.parse(readFileSync(path.join(dir, "tsconfig.json"), "utf8"));
      expect(tsconfig.compilerOptions.strict).toBe(true);
      expect(tsconfig.exclude).toContain("src/**/*.test.ts");

      mkdirSync(path.join(dir, "src", "nested"), { recursive: true });
      writeFileSync(path.join(dir, "src", "routes.ts"), "export const customRoute = true;\n", "utf8");
      writeFileSync(path.join(dir, "src", "nested", "worker.ts"), "export const customWorker = true;\n", "utf8");

      const upgraded = cliUpgradeApplication(dir, { toAbi: "1.1.0", apply: true });
      expect(upgraded.compatible).toBe(true);
      expect(upgraded.handwrittenFilesPreserved).toEqual([
        "src/index.ts",
        "src/routes.ts",
        "src/index.test.ts",
        "src/nested/worker.ts",
      ]);
      const updatedManifest = JSON.parse(readFileSync(path.join(dir, "vibress.app.json"), "utf8"));
      expect(updatedManifest.apiVersion).toBe("^1.1.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses malformed manifest or invalid ABI type without modifying the external app manifest", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vibress-ext-crm-invalid-"));
    const manifestPath = path.join(dir, "vibress.app.json");
    const manifest = { id: "ext-crm", apiVersion: 1 };
    try {
      writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
      expect(() => cliUpgradeApplication(dir, { toAbi: "1.1.0", apply: true })).toThrow(
        "invalid apiVersion",
      );
      expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual(manifest);

      writeFileSync(manifestPath, "[]", "utf8");
      expect(() => cliUpgradeApplication(dir, { toAbi: "1.1.0", apply: true })).toThrow(
        "invalid vibress.app.json",
      );
      expect(readFileSync(manifestPath, "utf8")).toBe("[]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
