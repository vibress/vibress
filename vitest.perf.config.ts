import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "scripts/__tests__/perf-suite.test.mjs",
      "scripts/__tests__/perf-suite-queue.test.mjs",
      "scripts/__tests__/start-perf-fixture.test.mjs",
      "scripts/__tests__/teardown-perf-fixture.test.mjs",
    ],
    fileParallelism: false,
  },
});
