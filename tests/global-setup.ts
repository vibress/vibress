import { runMigrations, seedDatabase, closeDbPool, getDb, publications } from "@vibress/database";

import { assertDisposableTestDatabaseEndpoint } from "./disposable-database-preflight";
import { isLocalM03Fixture, m03PhysicalCommand } from "./fixtures/m03-recovery-fixture";

export async function setup() {
  // Defense in depth for callers that invoke this setup outside the root config.
  assertDisposableTestDatabaseEndpoint();
  const physical = process.env.M03_PHYSICAL_COMPONENT === "1";
  const normative = process.env.M03_NORMATIVE_PHYSICAL === "1" ||
    process.env.M03_NORMATIVE_BUSINESS_PHYSICAL === "1" ||
    Boolean(process.env.M03_NORMATIVE_BACKFILL_PHYSICAL);
  const c01 = process.env.M03_C01_LOGICAL_RESTORE === "1";
  const backfillCrash = process.env.M03_BACKFILL_PROCESS_DEATH === "1";
  if ((normative && !physical) || (c01 && !isLocalM03Fixture && !physical) || (backfillCrash && !isLocalM03Fixture && !physical)) {
    throw new Error("M03 recovery scenario requires the dedicated fixture");
  }
  if (isLocalM03Fixture || physical) {
    if (process.env.DATABASE_URL !== "postgresql://vibress:vibress@127.0.0.1:5433/vibress") {
      throw new Error("M03 recovery requires the owned fixture's canonical loopback URL");
    }
    m03PhysicalCommand("assert-owned");
  }
  console.log("Global setup: Running database migrations...");
  await runMigrations();
  console.log(
    "Global setup: Seeding database with roles, permissions, and dev users...",
  );
  await seedDatabase();
  const db = getDb();
  await db
    .insert(publications)
    .values([
      {
        id: "pub_alpha",
        workspaceId: "ws_default",
        name: "Alpha Pub",
        slug: "alpha",
        primaryLocale: "en",
      },
      {
        id: "pub_beta",
        workspaceId: "ws_default",
        name: "Beta Pub",
        slug: "beta",
        primaryLocale: "en",
      },
    ])
    .onConflictDoNothing();
  console.log("Global setup: Database setup completed.");
  // Cluster-wide disposable PITR must not retain an idle global-setup backend.
  if (physical) await closeDbPool();
}

export async function teardown() {
  await closeDbPool();
}

