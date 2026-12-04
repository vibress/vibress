// Disposable real-PostgreSQL fixture helper for the D02-C01 migration test.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Client } from "pg";

export async function migrateDisposableD02C01(client: Client, migrationsFolder: string): Promise<void> {
  const identity = (await client.query<{ database: string; version: number }>(
    "SELECT current_database() AS database,current_setting('server_version_num')::int AS version",
  )).rows[0];
  if (!identity || !/^d02c01_[a-f0-9]+_fresh$/.test(identity.database) ||
      identity.version < 160000 || identity.version >= 170000) {
    throw new Error("Refusing D02-C01 fresh-install migration outside disposable PG16 fixture");
  }
  await migrate(drizzle(client), { migrationsFolder });
}
