#!/usr/bin/env node
/**
 * Validates docs/deployment/ecosystem-release-manifest.json against live
 * Core, Plugin SDK, and @vibress/studio-* dependency pins. Fails closed on
 * schema drift, version mismatch, bad SHAs, or cleared mandatory holds.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHA40 = /^[0-9a-f]{40}$/;
const REQUIRED_HOLDS = [
  "PRODUCTION_NO_GO",
  "RISK_ACCEPTANCE_NONE",
  "RELEASE_AUTHORIZATION_PENDING",
  "CORE_RELEASE_PUBLICATION_FROZEN",
  "ECOSYSTEM_PUBLICATION_FROZEN",
  "M09_M12_DEVELOPMENT_FROZEN",
];
const STUDIO_PIN_FILES = [
  "package.json",
  "apps/admin/package.json",
  "apps/api/package.json",
  "apps/web/package.json",
  "apps/worker/package.json",
  "packages/database/package.json",
];

function readJson(root, rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
}

export function validateEcosystemManifest(root) {
  const errors = [];
  const manifestPath = "docs/deployment/ecosystem-release-manifest.json";
  const manifest = readJson(root, manifestPath);

  if (manifest.schemaVersion !== 1) errors.push("bad schemaVersion (expected 1)");
  if (manifest.organization !== "vibress") errors.push("bad organization (expected vibress)");
  if (manifest.publicationAuthorized !== false) errors.push("publicationAuthorized must remain false while frozen");
  if (manifest.productionAuthorized !== false) errors.push("productionAuthorized must remain false while NO_GO");
  if (manifest.backupErasureClaim !== "NOT_CLAIMED") errors.push("backupErasureClaim must remain NOT_CLAIMED");

  const holds = new Set(manifest.holds ?? []);
  for (const h of REQUIRED_HOLDS) {
    if (!holds.has(h)) errors.push(`missing required hold: ${h}`);
  }

  const rootPkg = readJson(root, "package.json");
  const sdkPkg = readJson(root, "packages/plugin-sdk/package.json");
  if (manifest.compatibility?.coreVersion !== rootPkg.version) {
    errors.push(`coreVersion mismatch: manifest=${manifest.compatibility?.coreVersion} package.json=${rootPkg.version}`);
  }
  if (manifest.compatibility?.pluginSdkVersion !== sdkPkg.version) {
    errors.push(`pluginSdkVersion mismatch: manifest=${manifest.compatibility?.pluginSdkVersion} plugin-sdk=${sdkPkg.version}`);
  }

  const expectedStudio = manifest.compatibility?.studioVersion;
  let studioPins = 0;
  for (const rel of STUDIO_PIN_FILES) {
    const pkg = readJson(root, rel);
    for (const [name, ver] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      if (!name.startsWith("@vibress/studio-")) continue;
      studioPins += 1;
      if (ver !== expectedStudio) {
        errors.push(`studio pin mismatch in ${rel}: ${name}@${ver} (expected ${expectedStudio})`);
      }
    }
  }
  if (studioPins === 0) errors.push("expected at least one @vibress/studio-* dependency pin");

  const seenRepos = new Set();
  for (const repo of manifest.repositories ?? []) {
    if (!repo.repository || seenRepos.has(repo.repository)) {
      errors.push(`missing or duplicate repository: ${repo.repository}`);
    }
    seenRepos.add(repo.repository);
    if (!SHA40.test(repo.sha ?? "")) errors.push(`${repo.repository}: invalid commit sha`);
    if (!SHA40.test(repo.tree ?? "")) errors.push(`${repo.repository}: invalid tree sha`);
  }
  for (const required of [
    "vibress/vibress",
    "vibress/studio",
    "vibress/plugins",
    "vibress/themes",
    "vibress/cli",
    "vibress/installer",
    "vibress/docs",
  ]) {
    if (!seenRepos.has(required)) errors.push(`missing required repository entry: ${required}`);
  }

  return {
    ok: errors.length === 0,
    repositories: seenRepos.size,
    studioPins,
    holds: holds.size,
    errors,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const result = validateEcosystemManifest(root);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
