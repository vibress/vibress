export default {
  test: {
    include: [
      "packages/security/src/__tests__/recovery-authority.test.ts",
      "packages/security/src/__tests__/external-backfill-ledger.test.ts",
      "packages/database/src/__tests__/platform-schema-backfill-recovery-evidence.test.ts",
      "packages/database/src/__tests__/platform-schema-backfill-recovery-planner.test.ts",
      "packages/storage-s3/src/__tests__/recovery-authority-s3-integration.test.ts",
    ],
    globalSetup: [],
    setupFiles: [],
  },
};
