import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  test: {
    include: [
      "apps/platform-reference/src/production-oidc-authentication-adapter.test.ts",
      "apps/platform-reference/src/topology.test.ts",
      "apps/platform-reference/src/production-oidc-keycloak.integration.test.ts",
    ],
    environment: "node",
    globalSetup: [
      path.resolve(root, "./tests/oidc-disposable-database-preflight.ts"),
    ],
    fileParallelism: false,
    passWithNoTests: false,
    testTimeout: 90_000,
    hookTimeout: 180_000,
  },
  resolve: {
    alias: Object.fromEntries([
      ["@vibress/database", "packages/database/src/index.ts"],
      ["@vibress/platform-kernel", "packages/platform-kernel/src/index.ts"],
      ["@vibress/tenancy", "packages/tenancy/src/index.ts"],
      ["@vibress/schema-engine", "packages/schema-engine/src/index.ts"],
      ["@vibress/security", "packages/security/src/index.ts"],
      ["@vibress/studio-core", "packages/studio-core/src/index.ts"],
      ["@vibress/config", "packages/config/src/index.ts"],
      ["@vibress/observability", "packages/observability/src/index.ts"],
    ].map(([name, value]) => [name, path.resolve(root, value)])),
  },
});
