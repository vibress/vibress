#!/usr/bin/env node
/**
 * Strict fail-closed verification for required CI wrapper jobs.
 *
 * Usage:
 *   node scripts/verify-ci-selection.mjs \
 *     --changes-result=<success|failure|...> \
 *     <label>=<selected>:<result> [...]
 *
 * <selected> must be exactly "true" or "false" (the classifier outputs).
 * Missing, empty, malformed, or unexpected values fail. A selected job must
 * have result "success". An unselected job may be "success" or "skipped"
 * only. The changes job itself must have succeeded. Exits 1 on any failure.
 */
import { pathToFileURL } from "node:url";

const VALID_RESULTS = new Set(["success", "skipped", "failure", "cancelled"]);

function parseArgs(argv) {
  let changesResult;
  const checks = [];

  for (const arg of argv) {
    if (arg.startsWith("--changes-result=")) {
      changesResult = arg.slice("--changes-result=".length);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq <= 0) {
      checks.push({
        label: arg,
        selected: undefined,
        result: undefined,
        malformed: true,
      });
      continue;
    }
    const label = arg.slice(0, eq);
    const rest = arg.slice(eq + 1);
    const colon = rest.lastIndexOf(":");
    if (colon < 0) {
      checks.push({
        label,
        selected: rest,
        result: undefined,
        malformed: true,
      });
      continue;
    }
    checks.push({
      label,
      selected: rest.slice(0, colon),
      result: rest.slice(colon + 1),
      malformed: false,
    });
  }

  return { changesResult, checks };
}

export function verifySelection({ changesResult, checks }) {
  const failures = [];

  if (changesResult !== "success") {
    failures.push(
      `changes result must be exactly "success", got ${JSON.stringify(changesResult ?? null)}`,
    );
  }

  if (!Array.isArray(checks) || checks.length === 0) {
    failures.push("at least one <label>=<selected>:<result> check is required");
  }

  for (const check of checks ?? []) {
    const { label, selected, result } = check;
    if (check.malformed || typeof label !== "string" || label.length === 0) {
      failures.push(`${label ?? "<unnamed>"}: malformed check argument`);
      continue;
    }
    if (selected !== "true" && selected !== "false") {
      failures.push(
        `${label}: selected must be exactly "true" or "false", got ${JSON.stringify(selected ?? null)}`,
      );
      continue;
    }
    if (!VALID_RESULTS.has(result)) {
      failures.push(
        `${label}: result must be one of ${[...VALID_RESULTS].join("|")}, got ${JSON.stringify(result ?? null)}`,
      );
      continue;
    }
    if (selected === "true" && result !== "success") {
      failures.push(`${label}: selected job must succeed, got "${result}"`);
    }
    if (selected === "false" && result !== "success" && result !== "skipped") {
      failures.push(
        `${label}: unselected job may only succeed or be skipped, got "${result}"`,
      );
    }
  }

  return failures;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const failures = verifySelection(parsed);

  console.log(
    `changes=${parsed.changesResult ?? "<missing>"} checks=${parsed.checks
      .map(
        (check) =>
          `${check.label}=${check.selected ?? "?"}:${check.result ?? "?"}`,
      )
      .join(" ")}`,
  );

  if (failures.length > 0) {
    for (const failure of failures)
      console.error(`verify-ci-selection: FAIL — ${failure}`);
    process.exit(1);
  }

  console.log("verify-ci-selection: OK — all required selections verified.");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
