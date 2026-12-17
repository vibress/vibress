import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { getConfig } from "@vibress/config";
import { getDb, getDbPool, closeDbPool } from "./connection";
import { prepareOnlineSearchLocaleMigration } from "./online-locale-migration";
import { provisionRuntimeRole, readRuntimeRoleConfig, readWorkerRuntimeRoleConfig } from "./runtime-role";
import {
  assertSafePlatformDeploymentVerifierRole,
  provisionPlatformDeploymentVerifierRole,
  readPlatformDeploymentVerifierConfig,
} from "./platform-deployment-verifier";
import path from "node:path";
import fs from "node:fs";
const currentDir =
  typeof __dirname !== "undefined" ? __dirname : process.cwd();

export const findMigrationsFolder = (): string => {
  if (process.env.MIGRATIONS_FOLDER && fs.existsSync(process.env.MIGRATIONS_FOLDER)) {
    return process.env.MIGRATIONS_FOLDER;
  }
  const candidates = [
    path.join(currentDir, "../migrations"),
    path.join(currentDir, "../../packages/database/migrations"),
    path.join(process.cwd(), "packages/database/migrations"),
    path.join(process.cwd(), "migrations"),
    "/repo/packages/database/migrations",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(currentDir, "../migrations");
};

export const runMigrations = async (): Promise<void> => {
  const db = getDb();
  const migrationsFolder = findMigrationsFolder();
  console.log(`Running migrations from ${migrationsFolder}...`);
  await prepareOnlineSearchLocaleMigration();
  await migrate(db, { migrationsFolder });

  const api = readRuntimeRoleConfig();
  const worker = readWorkerRuntimeRoleConfig();
  const verifier = readPlatformDeploymentVerifierConfig();
  const roles = [api, worker, verifier].filter((role) => role !== null);
  if (new Set(roles.map((role) => role.roleName)).size !== roles.length ||
      new Set(roles.map((role) => role.password)).size !== roles.length) {
    throw new Error("API, Worker, and deployment verifier must use distinct database roles and passwords");
  }
  for (const role of [api, worker]) {
    if (!role) continue;
    const client = await getDbPool().connect();
    let ready = false;
    try {
      await provisionRuntimeRole(client, role);
      ready = true;
      console.log(`Runtime role "${role.roleName}" provisioned without schema CREATE.`);
    } finally {
      client.release(!ready);
    }
  }
  if (verifier) {
    const client = await getDbPool().connect();
    let ready = false;
    try {
      await provisionPlatformDeploymentVerifierRole(client, verifier);
      ready = true;
      const verifierUrl = new URL(getConfig().database.url);
      verifierUrl.username = verifier.roleName;
      verifierUrl.password = verifier.password;
      const verifierClient = new Client({ connectionString: verifierUrl.toString() });
      await verifierClient.connect();
      try {
        await assertSafePlatformDeploymentVerifierRole(verifierClient);
      } finally {
        await verifierClient.end();
      }
      console.log(`Read-only deployment verifier "${verifier.roleName}" provisioned and asserted.`);
    } finally {
      client.release(!ready);
    }
  }

  console.log("Migrations completed successfully.");
};

const isCliExecution = () => {
  try {
    if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
      return true;
    }
  } catch {
    // ESM scope where module/require might be guarded
  }
  if (process.argv[1]) {
    const scriptPath = process.argv[1];
    if (scriptPath.endsWith("migrate.js") || scriptPath.endsWith("migrate.ts") || scriptPath.endsWith("migrate.mjs")) {
      return true;
    }
  }
  return false;
};

if (isCliExecution()) {
  runMigrations()
    .then(() => closeDbPool())
    .catch(async (err) => {
      console.error("Migration failed:", err);
      await closeDbPool();
      process.exit(1);
    });
}
