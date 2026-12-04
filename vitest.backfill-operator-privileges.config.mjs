export default {
  test: {
    include: ["tests/integration/m03-backfill-operator-privileges.test.ts"],
    globalSetup: [],
    setupFiles: [],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
};
