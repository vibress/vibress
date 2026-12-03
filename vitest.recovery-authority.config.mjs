export default {
  test: {
    include: [
      "packages/security/src/__tests__/recovery-authority.test.ts",
      "packages/security/src/__tests__/external-backfill-ledger.test.ts",
      "packages/storage-s3/src/__tests__/recovery-authority-s3-integration.test.ts",
    ],
    globalSetup: [],
    setupFiles: [],
  },
};
