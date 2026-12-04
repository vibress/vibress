import rootConfig from "./vitest.config";

export default {
  ...rootConfig,
  test: {
    ...rootConfig.test,
    environment: "node",
    globalSetup: [],
    include: [
      "packages/plugin-core/src/**/*.test.ts",
      "packages/domains/plugins/tests/unified-module-admission.test.ts",
      "packages/domains/plugins/tests/plugins-service.test.ts",
      "packages/domains/plugins/tests/plugin-upgrade-plan.test.ts",
      "apps/api/src/plugins/__tests__/trusted-external-plugin-host.test.ts",
      "apps/api/src/plugins/__tests__/trusted-release-attestation.test.ts",
      "apps/api/src/plugins/__tests__/operator-release-preflight.test.ts",
      "apps/api/src/plugins/__tests__/operator-release-admission.test.ts",
      "tests/architecture/m00-boundary-contract.test.ts",
    ],
    exclude: [],
    fileParallelism: false,
  },
};
