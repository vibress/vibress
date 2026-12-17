import path from "node:path";
import rootConfig from "./vitest.config";

export default {
  ...rootConfig,
  test: {
    ...rootConfig.test,
    environment: "node",
    globalSetup: [
      path.resolve(__dirname, "./tests/disposable-database-preflight.ts"),
    ],
    include: [
      "tests/integration/m05-e01-runtime.test.ts",
      "tests/integration/m05-e01-deployment-identity.test.ts",
      "packages/database/src/__tests__/runtime-role.test.ts",
      "packages/domains/plugins/tests/unified-module-release-postgres.test.ts",
      "apps/api/src/plugins/__tests__/trusted-external-plugin-host.test.ts",
      "apps/worker/src/processors/__tests__/plugin-event-worker.test.ts",
      "packages/domains/plugins/tests/plugins-service.test.ts",
      "apps/api/src/plugins/__tests__/operator-release-preflight.test.ts",
      "apps/api/src/plugins/__tests__/trusted-release-attestation.test.ts",
      "tests/architecture/m00-boundary-contract.test.ts",
    ],
    exclude: [],
    fileParallelism: false,
  },
};
