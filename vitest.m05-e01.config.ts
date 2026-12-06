import rootConfig from "./vitest.config";

export default {
  ...rootConfig,
  test: {
    ...rootConfig.test,
    environment: "node",
    globalSetup: [],
    include: [
      "tests/integration/m05-e01-runtime.test.ts",
      "packages/domains/plugins/tests/unified-module-release-postgres.test.ts",
      "apps/api/src/plugins/__tests__/trusted-external-plugin-host.test.ts",
      "apps/api/src/plugins/__tests__/operator-release-preflight.test.ts",
      "apps/api/src/plugins/__tests__/trusted-release-attestation.test.ts",
      "tests/architecture/m00-boundary-contract.test.ts",
    ],
    exclude: [],
    fileParallelism: false,
  },
};
