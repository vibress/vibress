#!/usr/bin/env node
/**
 * Unified Vibress local development resource management.
 *
 * Usage:
 *   node scripts/dev-resources.mjs status
 *   node scripts/dev-resources.mjs stop
 *   node scripts/dev-resources.mjs clean [--apply] [--include-caches]
 *
 * Safety invariants:
 * - Never targets non-Vibress Docker resources (ruxbase, rb_*, supabase, etc.).
 * - Never runs `docker system prune` or global `docker volume prune`.
 * - Never deletes persistent DB/WAL/Redis/content volumes.
 * - Never removes an active running disposable container unless owner PID is
 *   confirmed dead on this host or its max-age has expired.
 * - Removes containers by immutable container ID, never by mutable name.
 * - Reports cleanup errors visibly and exits non-zero when any removal fails.
 * - `clean` is strictly dry-run by default unless `--apply` is passed.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  VIBRESS_CREATED_AT_LABEL,
  VIBRESS_DISPOSABLE_LABEL,
  VIBRESS_HOST_LABEL,
  VIBRESS_MAX_AGE_SECONDS_LABEL,
  VIBRESS_OWNER_PID_LABEL,
  VIBRESS_RUN_ID_LABEL,
  assessDisposableStaleness,
  isPersistentProject,
  removeOwnedDisposableContainer,
} from "./lib/disposable-docker.mjs";

const REPO_ROOT = process.cwd();
const DISPOSABLE_NAME_PATTERNS = [
  /^vibress-(?:pg16|qa-pg16|oidc|stabilization)-/,
];
const VIBRESS_NETWORK_PATTERNS = [
  /^vibress-qa-/,
  /^vibress-readiness-/,
  /^vibress-stabilization-/,
  /^plugin-visual-integration_default$/,
  /^release-stab-task-linux$/,
];
const CACHE_DIRS = [".nx", "apps/web/.next"];

function runCmd(cmd, args, { allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

export function isDisposableContainerRecord(record, options = {}) {
  if (record.project && isPersistentProject(record.project)) return false;
  if (record.disposable === "true") {
    return assessDisposableStaleness(record, options).stale;
  }
  if (record.state !== "exited" && record.state !== "created" && record.state !== "dead") {
    return false;
  }
  return DISPOSABLE_NAME_PATTERNS.some((re) => re.test(record.name));
}

export function isDisposableVibressNetwork(net) {
  if (net.inspectError || !Number.isInteger(net.containers)) return false;
  if (net.containers > 0) return false;
  if (net.name === "vibress_default" || net.name.startsWith("vibress-dogfood_")) {
    return false;
  }
  return VIBRESS_NETWORK_PATTERNS.some((re) => re.test(net.name));
}

function listDockerContainers() {
  const namesOut = runCmd("docker", ["ps", "-a", "--format", "{{.Names}}"], {
    allowFail: true,
  });
  if (!namesOut) return [];
  const names = namesOut.split(/\r?\n/).filter(Boolean);
  const results = [];
  for (const rawTarget of names) {
    const line = runCmd(
      "docker",
      [
        "inspect",
        "--format",
        [
          "{{.Id}}",
          "{{.Name}}",
          "{{.State.Status}}",
          `{{index .Config.Labels "com.docker.compose.project"}}`,
          `{{index .Config.Labels "${VIBRESS_DISPOSABLE_LABEL}"}}`,
          `{{index .Config.Labels "${VIBRESS_RUN_ID_LABEL}"}}`,
          `{{index .Config.Labels "${VIBRESS_OWNER_PID_LABEL}"}}`,
          `{{index .Config.Labels "${VIBRESS_HOST_LABEL}"}}`,
          `{{index .Config.Labels "${VIBRESS_CREATED_AT_LABEL}"}}`,
          `{{index .Config.Labels "${VIBRESS_MAX_AGE_SECONDS_LABEL}"}}`,
          `{{index .Config.Labels "com.docker.compose.project.config_files"}}`,
        ].join("|"),
        rawTarget,
      ],
      { allowFail: true },
    );
    if (!line) continue;
    const [
      id,
      rawName,
      state,
      project,
      disposable,
      runId,
      ownerPid,
      host,
      createdAt,
      maxAgeSeconds,
      configFiles,
    ] = line.split("|");
    const name = rawName.replace(/^\//, "");
    const record = {
      id,
      name,
      state,
      status: state,
      project,
      disposable,
      runId,
      ownerPid,
      host,
      createdAt,
      maxAgeSeconds,
      configFiles,
    };
    if (
      record.disposable === "true" ||
      record.project?.startsWith("vibress") ||
      DISPOSABLE_NAME_PATTERNS.some((re) => re.test(record.name))
    ) {
      results.push(record);
    }
  }
  return results;
}

function listDockerNetworks() {
  const out = runCmd("docker", ["network", "ls", "--format", "{{.Name}}"], {
    allowFail: true,
  });
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter((n) => n && n !== "bridge" && n !== "host" && n !== "none")
    .filter(
      (name) =>
        name.includes("vibress") ||
        VIBRESS_NETWORK_PATTERNS.some((re) => re.test(name)),
    )
    .map((name) => {
      try {
        const countRaw = runCmd("docker", [
          "network",
          "inspect",
          name,
          "--format",
          "{{len .Containers}}",
        ]);
        const parsed = Number.parseInt(countRaw, 10);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return { name, containers: null, inspectError: true };
        }
        return { name, containers: parsed, inspectError: false };
      } catch {
        return { name, containers: null, inspectError: true };
      }
    });
}

function listWorktrees(containers) {
  const out = runCmd("git", ["worktree", "list", "--porcelain"], { allowFail: true });
  if (!out) return [];
  const entries = [];
  let current = {};
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current.worktree) entries.push({ ...current, path: current.worktree });
      current = {};
      continue;
    }
    const [key, ...rest] = line.split(" ");
    current[key] = rest.join(" ");
  }
  if (current.worktree) entries.push({ ...current, path: current.worktree });
  return entries.map((wt) => ({
    ...wt,
    mountedBy: containers
      .filter((c) => {
        if (!c.configFiles) return false;
        return c.configFiles
          .split(",")
          .some((cfg) => cfg.trim() === wt.path || cfg.trim().startsWith(`${wt.path}${path.sep}`));
      })
      .map((c) => c.name),
  }));
}

function cmdStatus() {
  const containers = listDockerContainers();
  const networks = listDockerNetworks();
  const worktrees = listWorktrees(containers);

  console.log("=== Vibress Docker Containers ===");
  if (containers.length === 0) {
    console.log("  (none found or Docker unavailable)");
  } else {
    for (const c of containers) {
      let tag = "[PERSISTENT/DEV]";
      if (c.disposable === "true") {
        const s = assessDisposableStaleness(c);
        tag = s.stale ? `[STALE-DISPOSABLE:${s.reason}]` : `[ACTIVE-DISPOSABLE:${s.reason}]`;
      } else if (isDisposableContainerRecord(c)) {
        tag = "[DISPOSABLE-LEGACY]";
      }
      console.log(`  ${tag} ${c.name} (${c.status}) id=${c.id?.slice(0, 12) || "-"} project=${c.project || "-"}`);
    }
  }

  console.log("\n=== Vibress Docker Networks ===");
  for (const n of networks) {
    const tag = isDisposableVibressNetwork(n) ? "[EMPTY/CLEANABLE]" : "[IN-USE/KEEP]";
    console.log(`  ${tag} ${n.name} (containers=${n.containers})`);
  }

  console.log("\n=== Git Worktrees ===");
  for (const wt of worktrees) {
    const mounted = wt.mountedBy.length ? ` MOUNTED_BY=[${wt.mountedBy.join(",")}]` : "";
    const prunable = wt.prunable !== undefined ? " [PRUNABLE]" : "";
    console.log(`  ${wt.path} (${wt.branch || "detached"})${prunable}${mounted}`);
  }

  console.log("\n=== Local Regenerable Caches ===");
  for (const rel of CACHE_DIRS) {
    const abs = path.join(REPO_ROOT, rel);
    console.log(`  ${fs.existsSync(abs) ? "[PRESENT]" : "[ABSENT]"} ${rel}`);
  }
}

function cmdStop() {
  const errors = [];
  const composeDev = path.join(REPO_ROOT, "compose.dev.yml");
  if (fs.existsSync(composeDev)) {
    console.log("Stopping Vibress dev services (preserving all volumes)...");
    try {
      runCmd("docker", ["compose", "-f", composeDev, "stop"]);
    } catch (err) {
      errors.push(`compose.dev.yml stop failed: ${String(err?.stderr ?? err?.message ?? err).trim()}`);
    }
  }
  const containers = listDockerContainers();
  for (const c of containers) {
    if (c.state === "running" && c.disposable === "true") {
      const s = assessDisposableStaleness(c);
      if (s.stale) {
        console.log(`Stopping stale disposable container: ${c.name} (${c.id.slice(0, 12)}) [${s.reason}]`);
        try {
          runCmd("docker", ["stop", c.id]);
        } catch (err) {
          errors.push(`docker stop ${c.name} failed: ${String(err?.stderr ?? err?.message ?? err).trim()}`);
        }
      } else {
        console.log(`Skipping active disposable container: ${c.name} [${s.reason}]`);
      }
    }
  }
  if (errors.length > 0) {
    console.error("Stop encountered errors:\n" + errors.map((e) => `  - ${e}`).join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log("Stop complete. Persistent database, WAL, Redis, and content volumes preserved.");
}

function cmdClean(args) {
  const apply = args.includes("--apply");
  const includeCaches = args.includes("--include-caches");
  const containers = listDockerContainers();
  const networks = listDockerNetworks();

  const disposableContainers = containers.filter((c) => isDisposableContainerRecord(c));
  const activeProtected = containers.filter(
    (c) => c.disposable === "true" && !isDisposableContainerRecord(c),
  );
  const emptyNetworks = networks.filter(isDisposableVibressNetwork);
  const presentCaches = includeCaches
    ? CACHE_DIRS.filter((rel) => fs.existsSync(path.join(REPO_ROOT, rel)))
    : [];

  console.log(
    apply
      ? "=== APPLYING TARGETED VIBRESS CLEANUP ==="
      : "=== DRY RUN (pass --apply to execute) ===",
  );
  console.log(`Disposable containers to remove (${disposableContainers.length}):`);
  for (const c of disposableContainers) {
    console.log(`  - ${c.name} (${c.status}) id=${c.id?.slice(0, 12) || "-"}`);
  }
  if (activeProtected.length > 0) {
    console.log(`Active disposable containers PROTECTED (${activeProtected.length}):`);
    for (const c of activeProtected) {
      console.log(`  - ${c.name} (${assessDisposableStaleness(c).reason})`);
    }
  }

  console.log(`Empty Vibress networks (${emptyNetworks.length}):`);
  for (const n of emptyNetworks) console.log(`  - ${n.name}`);

  console.log("Git worktree prune: yes");
  if (includeCaches) {
    console.log(`Local caches (${presentCaches.length}):`);
    for (const rel of presentCaches) console.log(`  - ${rel}`);
  }

  if (!apply) {
    console.log("\nNo changes made. Re-run with --apply (and optional --include-caches) to clean.");
    return;
  }

  const errors = [];
  for (const c of disposableContainers) {
    console.log(`Removing disposable container + anonymous volumes by immutable ID: ${c.name} (${c.id.slice(0, 12)})`);
    try {
      if (c.disposable === "true" && c.runId) {
        const res = removeOwnedDisposableContainer(c.id, c.runId, {
          expectedContainerId: c.id,
        });
        if (!res.removed && res.reason !== "not-found") {
          errors.push(`docker rm ${c.name} (${c.id.slice(0, 12)}): ${res.reason} ${res.error || ""}`.trim());
        }
      } else {
        // Legacy unlabeled inactive container: re-verify immutable ID, state, and non-persistent project.
        const fresh = runCmd("docker", [
          "inspect",
          "--format",
          `{{.Id}}|{{.State.Status}}|{{index .Config.Labels "com.docker.compose.project"}}`,
          c.id,
        ]);
        const [freshId, freshState, freshProject] = fresh.split("|");
        if (freshId !== c.id || (freshProject && isPersistentProject(freshProject))) {
          errors.push(`refused removal of ${c.name}: ownership/project guard failed`);
          continue;
        }
        if (freshState !== "exited" && freshState !== "dead" && freshState !== "created") {
          errors.push(`refused removal of ${c.name}: state changed to ${freshState}`);
          continue;
        }
        runCmd("docker", ["rm", "-f", "-v", freshId]);
      }
    } catch (err) {
      errors.push(`docker rm ${c.name} (${c.id.slice(0, 12)}): ${String(err?.stderr ?? err?.message ?? err).trim()}`);
    }
  }
  for (const n of emptyNetworks) {
    console.log(`Removing empty network: ${n.name}`);
    try {
      runCmd("docker", ["network", "rm", n.name]);
    } catch (err) {
      errors.push(`docker network rm ${n.name}: ${String(err?.stderr ?? err?.message ?? err).trim()}`);
    }
  }
  try {
    runCmd("git", ["worktree", "prune"]);
  } catch (err) {
    errors.push(`git worktree prune: ${String(err?.stderr ?? err?.message ?? err).trim()}`);
  }
  for (const rel of presentCaches) {
    const target = path.join(REPO_ROOT, rel);
    console.log(`Removing regenerable cache: ${rel}`);
    fs.rmSync(target, { recursive: true, force: true });
  }

  if (errors.length > 0) {
    console.error("\nCleanup completed with ERRORS:\n" + errors.map((e) => `  - ${e}`).join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log("Targeted cleanup complete. Persistent volumes and unrelated projects untouched.");
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "status") cmdStatus();
  else if (command === "stop") cmdStop();
  else if (command === "clean") cmdClean(rest);
  else {
    console.error(
      "Usage: node scripts/dev-resources.mjs <status|stop|clean [--apply] [--include-caches]>",
    );
    process.exit(1);
  }
}
