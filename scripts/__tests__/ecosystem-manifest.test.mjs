// @vitest-environment node
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateEcosystemManifest } from "../verify-ecosystem-manifest.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function makeFixture(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibress-eco-manifest-"));
  const manifestRel = "docs/deployment/ecosystem-release-manifest.json";
  fs.mkdirSync(path.join(dir, "docs/deployment"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages/plugin-sdk"), { recursive: true });
  for (const app of ["apps/admin", "apps/api", "apps/web", "apps/worker", "packages/database"]) {
    fs.mkdirSync(path.join(dir, app), { recursive: true });
  }
  const copy = (rel) => fs.copyFileSync(path.join(repoRoot, rel), path.join(dir, rel));
  copy("package.json");
  copy("packages/plugin-sdk/package.json");
  for (const rel of [
    "apps/admin/package.json",
    "apps/api/package.json",
    "apps/web/package.json",
    "apps/worker/package.json",
    "packages/database/package.json",
  ]) {
    copy(rel);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, manifestRel), "utf8"));
  if (mutate) mutate(manifest, dir);
  fs.writeFileSync(path.join(dir, manifestRel), JSON.stringify(manifest, null, 2));
  return dir;
}

describe("Ecosystem release manifest validator (P00)", () => {
  it("validates the committed canonical manifest with zero errors", () => {
    const result = validateEcosystemManifest(repoRoot);
    expect(result.ok).toBe(true);
    expect(result.repositories).toBe(14);
    expect(result.studioPins).toBe(19);
    expect(result.holds).toBe(6);
    expect(result.errors).toEqual([]);
  });

  it("fails closed when publication/production flags or holds are weakened", () => {
    const dir = makeFixture((m) => {
      m.publicationAuthorized = true;
      m.productionAuthorized = true;
      m.backupErasureClaim = "ERASED";
      m.holds = m.holds.filter((h) => h !== "PRODUCTION_NO_GO");
    });
    try {
      const result = validateEcosystemManifest(dir);
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining("publicationAuthorized"),
          expect.stringContaining("productionAuthorized"),
          expect.stringContaining("backupErasureClaim"),
          expect.stringContaining("PRODUCTION_NO_GO"),
        ]),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on version mismatches, bad SHAs, and missing required repositories", () => {
    const dir = makeFixture((m) => {
      m.schemaVersion = 99;
      m.compatibility.coreVersion = "9.9.9";
      m.compatibility.studioVersion = "0.9.9";
      m.repositories[0].sha = "not-a-sha";
      m.repositories = m.repositories.filter((r) => r.repository !== "vibress/installer");
    });
    try {
      const result = validateEcosystemManifest(dir);
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining("schemaVersion"),
          expect.stringContaining("coreVersion mismatch"),
          expect.stringContaining("studio pin mismatch"),
          expect.stringContaining("invalid commit sha"),
          expect.stringContaining("missing required repository entry: vibress/installer"),
        ]),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
