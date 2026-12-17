import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("enforces authoritative room hydration, provider fencing, IME, selection, and recovery", () => {
  const probe = resolve("packages/studio-react/src/__tests__/fixtures/studio-collaboration-matrix.cjs");
  const output = execFileSync(process.execPath, ["--import", "tsx", probe], { encoding: "utf8" });
  const lastLine = output.trim().split("\n").at(-1) ?? "";
  expect(JSON.parse(lastLine)).toEqual({
    pausedBeforeSync: true,
    resumedAfterSync: true,
    delayedHttpIgnored: true,
    staleCallbackIgnored: true,
    disconnectRetainsDraft: true,
    providerFailureFailClosed: true,
    concurrentAndImeConverged: true,
    selectionPreserved: true,
    autosaveReloadPreserved: true,
  });
});
