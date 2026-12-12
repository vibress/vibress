export default {
  test: {
    include: ["tests/integration/m03-backfill-pitr-forward-repair.test.ts"],
    globalSetup: [],
    setupFiles: [],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
};
