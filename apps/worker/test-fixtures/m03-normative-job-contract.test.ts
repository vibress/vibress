import { describe, expect, it } from "vitest";
import { referenceJobCompatibleWithWorker } from "./m03-normative-job-contract";

describe("M03 mixed-version worker contract", () => {
  it.each([
    ["v1 job on v1 worker", 1, 1, true],
    ["v1 job on v2 worker", 2, 1, true],
    ["v2 job on v2 worker", 2, 2, true],
    ["v2 job on v1 worker", 1, 2, false],
  ] as const)(
    "handles %s",
    (_caseName, workerVersion, jobVersion, compatible) => {
      expect(referenceJobCompatibleWithWorker(workerVersion, jobVersion)).toBe(
        compatible,
      );
    },
  );
});
