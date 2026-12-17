import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));

export default {
  test: {
    include: ["tests/integration/m03-backfill-operator-privileges.test.ts"],
    globalSetup: [
      path.resolve(root, "./tests/disposable-database-preflight.ts"),
    ],
    setupFiles: [],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
};
