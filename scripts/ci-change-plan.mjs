#!/usr/bin/env node
/**
 * Conservative CI change classification.
 *
 * The classifier is deliberately dependency-free so the `changes` job can run
 * before pnpm installs dependencies. Unknown, shared, infrastructure, or
 * database changes fall back to the full validation plan. Only a pull request
 * whose every changed file is documentation can use the docs-only plan.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ROOT_SHARED_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "nx.json",
  "tsconfig.base.json",
  "eslint.config.mjs",
  ".node-version",
  ".nvmrc",
]);

const SHARED_PACKAGE_PREFIXES = [
  "packages/config/",
  "packages/security/",
  "packages/tenancy/",
  "packages/utils/",
  "packages/i18n/",
  "packages/observability/",
  "packages/storage-core/",
  "packages/storage-s3/",
  "packages/cache/",
];

const INFRASTRUCTURE_PREFIXES = [
  ".github/",
  "docker/",
  "infrastructure/",
  "scripts/",
  "nginx/",
];

function isPlainRelativePath(path) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").includes("..")
  );
}

function normalizePath(file) {
  return String(file).trim().replace(/^\.\//, "");
}

const SENSITIVE_DOCS_PREFIXES = [
  "docs/06-security/",
  "docs/14-decisions/",
  "docs/platform-roadmap/",
  "docs/reports/evidence/",
];

const SENSITIVE_DOCS_TOKENS =
  /(security|governance|policies|policy|evidence|contracts?|ledger|inventory|manifest|audits?|rubric|compliance|threat|vulnerabilit(?:y|ies)|privileges?|permissions?)/;

function isSensitiveDocumentationPath(path) {
  const lower = path.toLowerCase();
  return (
    SENSITIVE_DOCS_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    SENSITIVE_DOCS_TOKENS.test(lower)
  );
}

function isDocumentationPath(path) {
  // Only genuinely inert Markdown may take the docs-only fast path. JSON/YAML
  // contracts, SQL, evidence indexes, governance/security specifications, and
  // other non-Markdown files under docs/ fall through to full validation.
  if (path === "README.md") return true;
  if (!path.startsWith("docs/")) return false;
  if (!/\.(md|mdx)$/.test(path)) return false;
  return !isSensitiveDocumentationPath(path);
}

function isSharedRootConfig(path) {
  return (
    ROOT_SHARED_FILES.has(path) ||
    /^tsconfig[^/]*\.json$/.test(path) ||
    /^(vitest|playwright)[^/]*\.config\.[cm]?[jt]s$/.test(path)
  );
}

function classifyPath(path, categories) {
  if (!isPlainRelativePath(path)) {
    categories.add("shared");
    categories.add("unknown");
    return;
  }

  if (
    path === ".dockerignore" ||
    INFRASTRUCTURE_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
    /^compose[^/]*\.ya?ml$/.test(path)
  ) {
    categories.add("infrastructure");
    categories.add("shared");
    return;
  }

  if (
    path.startsWith("packages/database/") ||
    path.includes("/migrations/") ||
    path.endsWith(".sql")
  ) {
    categories.add("database");
    return;
  }

  if (path.startsWith("docs/")) {
    // Reached only for documentation paths that are not inert Markdown
    // (contracts, evidence, security/governance specs, non-Markdown files):
    // fail closed to the full plan.
    categories.add("shared");
    categories.add("unknown");
    return;
  }

  if (
    isSharedRootConfig(path) ||
    SHARED_PACKAGE_PREFIXES.some((prefix) => path.startsWith(prefix))
  ) {
    categories.add("shared");
    return;
  }

  if (
    path.startsWith("apps/admin/") ||
    path.startsWith("apps/studio/") ||
    path.startsWith("packages/studio-") ||
    path.startsWith("packages/studio/") ||
    path.startsWith("packages/content-modeler/")
  ) {
    categories.add("admin-studio");
    return;
  }

  if (
    path.startsWith("apps/web/") ||
    path.startsWith("apps/portal/") ||
    path.startsWith("packages/theme-core/") ||
    path.startsWith("packages/themes-registry/") ||
    path.startsWith("themes/") ||
    path.startsWith("assets/brand/")
  ) {
    categories.add("public-web");
    return;
  }

  if (
    path.startsWith("apps/worker/") ||
    path.startsWith("packages/events/") ||
    path.startsWith("packages/queue/")
  ) {
    categories.add("worker-events");
    return;
  }

  if (
    path.startsWith("apps/platform-reference/") ||
    path.startsWith("packages/plugin-") ||
    path.startsWith("packages/platform-kernel/") ||
    path.startsWith("packages/schema-engine/") ||
    path.startsWith("packages/m04-consumer-tests/") ||
    path.startsWith("packages/domains/plugins/")
  ) {
    categories.add("plugins-sdk");
    return;
  }

  if (
    path.startsWith("apps/api/") ||
    path.startsWith("packages/domains/") ||
    path.startsWith("packages/api-contracts/")
  ) {
    categories.add("api-domain");
    return;
  }

  if (path.startsWith("tests/integration/")) {
    categories.add("api-domain");
    categories.add("database");
    categories.add("worker-events");
    return;
  }

  if (path.startsWith("tests/e2e/") || path.startsWith("tests/e2e-platform/")) {
    categories.add("admin-studio");
    categories.add("public-web");
    categories.add("api-domain");
    return;
  }

  if (path.startsWith("tests/acceptance/")) {
    categories.add("admin-studio");
    categories.add("public-web");
    categories.add("api-domain");
    return;
  }

  if (path.startsWith("tests/")) {
    categories.add("shared");
    return;
  }

  categories.add("shared");
  categories.add("unknown");
}

export function classifyChangedFiles(files) {
  const normalized = [
    ...new Set(files.map(normalizePath).filter(Boolean)),
  ].sort();
  const categories = new Set();
  let documentationOnly = normalized.length > 0;

  for (const file of normalized) {
    if (isDocumentationPath(file) && isPlainRelativePath(file)) continue;
    documentationOnly = false;
    classifyPath(file, categories);
  }

  return {
    files: normalized,
    categories: [...categories].sort(),
    documentationOnly,
  };
}

export function buildChangePlan(
  files,
  { eventName = "", hasBase = false } = {},
) {
  const classified = classifyChangedFiles(files);
  const categories = new Set(classified.categories);
  const hasKnownCodeCategory = [
    "admin-studio",
    "public-web",
    "api-domain",
    "database",
    "worker-events",
    "plugins-sdk",
  ].some((category) => categories.has(category));
  const forcesFull =
    categories.has("shared") ||
    categories.has("infrastructure") ||
    categories.has("database") ||
    categories.has("unknown") ||
    !hasKnownCodeCategory;

  let mode = "full";
  if (eventName === "pull_request" && hasBase && classified.documentationOnly) {
    mode = "docs";
  } else if (
    eventName === "pull_request" &&
    hasBase &&
    !forcesFull &&
    classified.files.length > 0
  ) {
    mode = "scoped";
  }

  // Integration tests run for every code plan. They are sharded across
  // parallel runners, so keeping them for scoped Admin/web changes costs
  // runner minutes but not wall-clock time, and avoids a weaker scoped gate.
  const runIntegration = mode !== "docs";
  const runE2e = mode !== "docs";

  return {
    mode,
    categories: classified.categories,
    changedFiles: classified.files,
    runDocs: mode === "docs",
    runStatic: mode !== "docs",
    runUnit: mode !== "docs",
    runIntegration,
    runM05: mode !== "docs",
    runMigrationReplay:
      mode === "full" ||
      categories.has("database") ||
      categories.has("shared") ||
      categories.has("infrastructure"),
    runLmsFixtures: runIntegration || runE2e,
    runPackageBuild: mode !== "docs",
    runE2e,
    runContainer: mode !== "docs",
    runPlatform: mode !== "docs",
    runThemeCapture:
      (mode === "full" && eventName !== "pull_request") ||
      categories.has("admin-studio") ||
      categories.has("public-web"),
    // Full Playwright suite runs on push/dispatch/schedule. Pull requests
    // keep the curated PR suite in both scoped and full plans, matching the
    // pre-existing PR gate; the scheduled/push full run is the backstop.
    fullSuite: eventName !== "pull_request",
  };
}

function gitOutput(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function changedFilesFromGit(baseSha, headSha, eventName) {
  if (
    !baseSha ||
    !headSha ||
    !/^[0-9a-f]{40}$/i.test(baseSha) ||
    !/^[0-9a-f]{40}$/i.test(headSha)
  ) {
    return { files: [], baseSha: "", hasBase: false };
  }

  try {
    let effectiveBase = baseSha;
    if (eventName === "pull_request") {
      effectiveBase = gitOutput(["merge-base", baseSha, headSha]);
    }
    // --no-renames emits both sides of a rename. Without it, renaming code
    // into docs/ would look like a docs-only change and skip code validation.
    const output = gitOutput([
      "diff",
      "--no-renames",
      "--name-only",
      `${effectiveBase}..${headSha}`,
    ]);
    return {
      files: output ? output.split("\n").filter(Boolean) : [],
      baseSha: effectiveBase.toLowerCase(),
      hasBase: true,
    };
  } catch {
    return { files: [], baseSha: "", hasBase: false };
  }
}

function resolvePlan() {
  const args = process.argv.slice(2);
  const eventName =
    process.env.CI_CHANGE_EVENT_NAME || process.env.GITHUB_EVENT_NAME || "";
  const headSha = (
    process.env.CI_CHANGE_HEAD_SHA ||
    process.env.GITHUB_SHA ||
    ""
  ).toLowerCase();
  const requestedBase =
    process.env.CI_CHANGE_BASE_SHA ||
    (eventName === "pull_request"
      ? process.env.CI_CHANGE_PR_BASE_SHA || ""
      : process.env.CI_CHANGE_PUSH_BEFORE_SHA || "");

  // The plan is always derived from the actual git diff between the base and
  // head commits. There is intentionally no environment file-list override.
  const fromGit = changedFilesFromGit(requestedBase, headSha, eventName);
  const files = fromGit.files;
  const baseSha = fromGit.baseSha;
  const hasBase = fromGit.hasBase;

  return {
    args,
    plan: buildChangePlan(files, { eventName, hasBase }),
    baseSha,
    headSha,
  };
}

function outputValue(value) {
  return typeof value === "boolean" ? String(value) : String(value);
}

function main() {
  const { args, plan, baseSha, headSha } = resolvePlan();
  const outputs = {
    mode: plan.mode,
    categories: plan.categories.join(","),
    changed_files_count: String(plan.changedFiles.length),
    run_docs: outputValue(plan.runDocs),
    run_static: outputValue(plan.runStatic),
    run_unit: outputValue(plan.runUnit),
    run_integration: outputValue(plan.runIntegration),
    run_m05: outputValue(plan.runM05),
    run_migration_replay: outputValue(plan.runMigrationReplay),
    run_lms_fixtures: outputValue(plan.runLmsFixtures),
    run_package_build: outputValue(plan.runPackageBuild),
    run_e2e: outputValue(plan.runE2e),
    run_container: outputValue(plan.runContainer),
    run_platform: outputValue(plan.runPlatform),
    run_theme_capture: outputValue(plan.runThemeCapture),
    full_suite: outputValue(plan.fullSuite),
    base_sha: baseSha,
    head_sha: headSha,
  };

  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ...plan, outputs }, null, 2)}\n`);
    return;
  }

  if (args.includes("--github-output")) {
    const destination = process.env.GITHUB_OUTPUT;
    if (!destination) throw new Error("GITHUB_OUTPUT is not set");
    const lines = Object.entries(outputs).map(
      ([name, value]) => `${name}=${value}`,
    );
    appendFileSync(destination, `${lines.join("\n")}\n`, "utf8");
    process.stderr.write(
      `CI change plan: mode=${plan.mode} categories=${plan.categories.join(",") || "none"} files=${plan.changedFiles.length}\n`,
    );
    return;
  }

  process.stdout.write(`${JSON.stringify({ ...plan, outputs }, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
