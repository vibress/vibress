// @vitest-environment node
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { verifySelection } from "../verify-ci-selection.mjs";

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../verify-ci-selection.mjs",
);

function runCli(args) {
  try {
    execFileSync(process.execPath, [scriptPath, ...args], { encoding: "utf8" });
    return 0;
  } catch (error) {
    return error.status ?? 1;
  }
}

const ok = { changesResult: "success" };

describe("required CI wrapper selection verification", () => {
  it("passes selected-success and unselected-skipped/success jobs", () => {
    expect(
      verifySelection({
        ...ok,
        checks: [
          { label: "unit", selected: "true", result: "success" },
          { label: "docs", selected: "false", result: "skipped" },
          { label: "m05", selected: "false", result: "success" },
        ],
      }),
    ).toEqual([]);
    expect(runCli(["--changes-result=success", "unit=true:success"])).toBe(0);
  });

  it("fails when a selected mandatory job is skipped, cancelled, or failed", () => {
    for (const result of ["skipped", "cancelled", "failure"]) {
      expect(
        verifySelection({
          ...ok,
          checks: [{ label: "unit", selected: "true", result }],
        }).length,
      ).toBeGreaterThan(0);
      expect(runCli(["--changes-result=success", `unit=true:${result}`])).toBe(
        1,
      );
    }
  });

  it("fails when an unselected job fails or is cancelled", () => {
    for (const result of ["failure", "cancelled"]) {
      expect(
        verifySelection({
          ...ok,
          checks: [{ label: "docs", selected: "false", result }],
        }).length,
      ).toBeGreaterThan(0);
    }
  });

  it("fails on missing, empty, or malformed selected outputs", () => {
    for (const selected of [
      undefined,
      "",
      "yes",
      "1",
      "TRUE",
      "True",
      " true",
    ]) {
      expect(
        verifySelection({
          ...ok,
          checks: [{ label: "unit", selected, result: "success" }],
        }).length,
        String(selected),
      ).toBeGreaterThan(0);
    }
    expect(runCli(["--changes-result=success", "unit=:success"])).toBe(1);
    expect(runCli(["--changes-result=success", "unit=yes:success"])).toBe(1);
    expect(runCli(["--changes-result=success"])).toBe(1);
  });

  it("fails on missing or malformed results and malformed arguments", () => {
    for (const result of [undefined, "", "succeeded", "pass", "SUCCESS"]) {
      expect(
        verifySelection({
          ...ok,
          checks: [{ label: "unit", selected: "true", result }],
        }).length,
        String(result),
      ).toBeGreaterThan(0);
    }
    expect(runCli(["--changes-result=success", "unit=true"])).toBe(1);
    expect(runCli(["--changes-result=success", "unit"])).toBe(1);
  });

  it("fails unless the changes job succeeded exactly", () => {
    for (const changesResult of [
      undefined,
      "",
      "skipped",
      "failure",
      "cancelled",
      "SUCCESS",
    ]) {
      expect(
        verifySelection({
          changesResult,
          checks: [{ label: "unit", selected: "true", result: "success" }],
        }).length,
        String(changesResult),
      ).toBeGreaterThan(0);
    }
    expect(runCli(["unit=true:success"])).toBe(1);
    expect(runCli(["--changes-result=failure", "unit=true:success"])).toBe(1);
    expect(runCli(["--changes-result=skipped", "unit=false:skipped"])).toBe(1);
  });
});
