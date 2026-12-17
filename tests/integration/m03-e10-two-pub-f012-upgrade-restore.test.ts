// @vitest-environment node
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { closeDbPool, runMigrations } from "../../packages/database/src/index";

const baseUrl = process.env.DATABASE_URL;
function resolvePg16Container(): string {
  if (process.env.VIBRESS_PG16_CONTAINER?.trim()) {
    return process.env.VIBRESS_PG16_CONTAINER.trim();
  }
  if (baseUrl) {
    try {
      const port = new URL(baseUrl).port || "5432";
      const found = execFileSync(
        "docker",
        ["ps", "--filter", `publish=${port}`, "--format", "{{.Names}}"],
        { encoding: "utf8" },
      )
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (found) return found;
    } catch {
      // fall back to default
    }
  }
  return "vibress-postgres-1";
}
const container = resolvePg16Container();
const enabled =
  process.env.VIBRESS_DISPOSABLE_ONLY === "true" &&
  Boolean(baseUrl) &&
  ["127.0.0.1", "localhost", "::1"].includes(new URL(baseUrl!).hostname);

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

describe.skipIf(!enabled)("M03 D-03 & M03-E10 (F-012): pre-0061 two-publication CMS+Studio upgrade & PG16 restore parity", () => {
  const suffix = randomBytes(4).toString("hex");
  const srcDb = `a02_e10_src_${suffix}`;
  const dstDb = `a02_e10_dst_${suffix}`;
  const nonOwnerRole = `a02_e10_rt_${suffix}`;
  const rolePass = randomBytes(12).toString("hex");

  afterAll(async () => {
    const adminUrl = new URL(baseUrl!);
    adminUrl.pathname = "/postgres";
    const admin = new Client({ connectionString: adminUrl.toString() });
    await admin.connect().catch(() => undefined);
    for (const db of [srcDb, dstDb]) {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [db],
      ).catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(db)}`).catch(() => undefined);
    }
    await admin.query(`DROP ROLE IF EXISTS ${admin.escapeIdentifier(nonOwnerRole)}`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it("upgrades pre-0061 two-publication CMS+Studio through 0074+, preserves Studio docs across pg_dump/pg_restore, and enforces 42501 on 0061", async () => {
    const adminUrl = new URL(baseUrl!);
    adminUrl.pathname = "/postgres";
    const admin = new Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(srcDb)}`);
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(dstDb)}`);
    await admin.query(
      `CREATE ROLE ${admin.escapeIdentifier(nonOwnerRole)} LOGIN PASSWORD ${admin.escapeLiteral(rolePass)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
    );
    await admin.end();

    const srcUrl = new URL(baseUrl!);
    srcUrl.pathname = `/${srcDb}`;
    const src = new Client({ connectionString: srcUrl.toString() });
    src.on("error", () => undefined);
    await src.connect();

    // 1. Apply migrations 0000..0060 manually (pre-0061 baseline) + register them in drizzle.__drizzle_migrations.
    const migrationsDir = path.resolve(process.cwd(), "packages/database/migrations");
    const journal = JSON.parse(readFileSync(path.join(migrationsDir, "meta/_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; tag: string; when: number }>;
    };
    const sqlFiles = readdirSync(migrationsDir).filter(f => f.endsWith(".sql")).sort();
    const pre0061 = sqlFiles.filter(f => f < "0061_");
    expect(pre0061.length).toBeGreaterThanOrEqual(60);

    await src.query(`CREATE SCHEMA IF NOT EXISTS drizzle`);
    await src.query(`
      CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id serial PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);

    for (const file of pre0061) {
      const sqlText = readFileSync(path.join(migrationsDir, file), "utf8");
      const statements = sqlText.split("--> statement-breakpoint").map(s => s.trim()).filter(Boolean);
      for (const stmt of statements) {
        await src.query(stmt);
      }
      const tag = file.replace(/\.sql$/, "");
      const entry = journal.entries.find(e => e.tag === tag);
      const hash = createHash("sha256").update(sqlText).digest("hex");
      await src.query(`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)`, [hash, entry?.when ?? Date.now()]);
    }

    // 2. Seed two publications (pub_alpha, pub_beta) + pub_default + Studio posts & revisions.
    await src.query(`INSERT INTO workspaces (id, name, slug) VALUES ('ws_e10', 'E10 WS', 'ws-e10') ON CONFLICT DO NOTHING`);
    await src.query(`
      INSERT INTO publications (id, workspace_id, name, slug, primary_locale) VALUES
      ('pub_default', 'ws_e10', 'Default Pub', 'default', 'en'),
      ('pub_alpha', 'ws_e10', 'Alpha Pub', 'alpha', 'en'),
      ('pub_beta', 'ws_e10', 'Beta Pub', 'beta', 'ar')
      ON CONFLICT (id) DO NOTHING
    `);
    await src.query(`
      INSERT INTO users (id, email, name, password_hash) VALUES
      ('usr_e10', 'e10@example.test', 'E10 Author', 'hash-placeholder')
      ON CONFLICT DO NOTHING
    `);
    await src.query(`
      INSERT INTO publication_memberships (id, publication_id, user_id, role) VALUES
      ('pm_e10_alpha', 'pub_alpha', 'usr_e10', 'editor'),
      ('pm_e10_beta', 'pub_beta', 'usr_e10', 'editor')
      ON CONFLICT DO NOTHING
    `);

    const studioAlpha = { version: 1, blocks: [{ id: "b1", type: "paragraph", text: "Alpha Studio Doc" }] };
    const studioBeta = { version: 1, blocks: [{ id: "b2", type: "paragraph", text: "مستند بيتا" }] };
    await src.query(
      `INSERT INTO posts (id, publication_id, title, slug, status, content, primary_author_id, created_by, updated_by) VALUES
       ('post_alpha_1', 'pub_alpha', 'Alpha Post', 'alpha-post', 'published', $1::jsonb, 'usr_e10', 'usr_e10', 'usr_e10'),
       ('post_beta_1', 'pub_beta', 'Beta Post', 'beta-post', 'published', $2::jsonb, 'usr_e10', 'usr_e10', 'usr_e10')`,
      [JSON.stringify(studioAlpha), JSON.stringify(studioBeta)],
    );
    await src.query(
      `INSERT INTO revisions (id, resource_type, resource_id, revision_number, title, slug, content, created_by) VALUES
       ('rev_alpha_1', 'post', 'post_alpha_1', 1, 'Alpha Post', 'alpha-post', $1::jsonb, 'usr_e10'),
       ('rev_beta_1', 'post', 'post_beta_1', 1, 'Beta Post', 'beta-post', $2::jsonb, 'usr_e10')`,
      [JSON.stringify(studioAlpha), JSON.stringify(studioBeta)],
    );
    await src.end();

    // 3. Upgrade pre-0061 DB through 0061..latest via runMigrations().
    const prevDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = srcUrl.toString();
    try {
      await runMigrations(srcUrl.toString());
    } finally {
      await closeDbPool();
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
    }

    const srcPost = new Client({ connectionString: srcUrl.toString() });
    srcPost.on("error", () => undefined);
    await srcPost.connect();
    const expectedPosts = (await srcPost.query(`SELECT id, publication_id, title, content FROM posts ORDER BY id`)).rows;
    const expectedRevs = (await srcPost.query(`SELECT id, resource_type, resource_id, revision_number, content FROM revisions ORDER BY id`)).rows;
    expect(expectedPosts).toHaveLength(2);
    expect(expectedRevs).toHaveLength(2);

    // 4. Verify 0061 trusted-owner boundary (M03 D-03 Option A): non-owner role receives 42501 on UPDATE/DELETE/TRUNCATE.
    await srcPost.query(`GRANT USAGE ON SCHEMA public TO ${srcPost.escapeIdentifier(nonOwnerRole)}`);
    await srcPost.query(`GRANT SELECT ON public.platform_legacy_cms_publications, public.platform_legacy_cms_installations, public.posts TO ${srcPost.escapeIdentifier(nonOwnerRole)}`);
    await srcPost.end();

    const rtSrcUrl = new URL(srcUrl.toString());
    rtSrcUrl.username = nonOwnerRole;
    rtSrcUrl.password = rolePass;
    const rtSrc = new Client({ connectionString: rtSrcUrl.toString() });
    await rtSrc.connect();
    await expect(
      rtSrc.query(`UPDATE public.platform_legacy_cms_publications SET publication_id = 'pub_default'`),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      rtSrc.query(`DELETE FROM public.platform_legacy_cms_publications`),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      rtSrc.query(`TRUNCATE TABLE public.platform_legacy_cms_publications`),
    ).rejects.toMatchObject({ code: "42501" });
    await rtSrc.end();

    // 5. Real PG16 logical dump + restore into dstDb inside disposable container.
    const dumpBytes = execFileSync("docker", [
      "exec", container, "pg_dump", "-U", "vibress", "--format=custom", "--dbname", srcDb,
    ], { maxBuffer: 32 * 1024 * 1024 });

    execFileSync("docker", [
      "exec", "-i", container, "pg_restore", "-U", "vibress", "--exit-on-error", "--single-transaction", "--dbname", dstDb,
    ], { input: dumpBytes, maxBuffer: 32 * 1024 * 1024 });

    const dstUrl = new URL(baseUrl!);
    dstUrl.pathname = `/${dstDb}`;
    const dst = new Client({ connectionString: dstUrl.toString() });
    await dst.connect();
    const restoredPosts = (await dst.query(`SELECT id, publication_id, title, content FROM posts ORDER BY id`)).rows;
    const restoredRevs = (await dst.query(`SELECT id, resource_type, resource_id, revision_number, content FROM revisions ORDER BY id`)).rows;
    expect(sha256(restoredPosts)).toBe(sha256(expectedPosts));
    expect(sha256(restoredRevs)).toBe(sha256(expectedRevs));
    expect(restoredPosts.some(p => p.publication_id === "pub_default")).toBe(false);
    await dst.end();

    const rtDstUrl = new URL(dstUrl.toString());
    rtDstUrl.username = nonOwnerRole;
    rtDstUrl.password = rolePass;
    const rtDst = new Client({ connectionString: rtDstUrl.toString() });
    await rtDst.connect();
    await expect(
      rtDst.query(`UPDATE public.platform_legacy_cms_publications SET publication_id = 'pub_default'`),
    ).rejects.toMatchObject({ code: "42501" });
    await rtDst.end();
  });
});
