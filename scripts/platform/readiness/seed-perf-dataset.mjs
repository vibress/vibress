#!/usr/bin/env node
/**
 * Seeds a deterministic 800-post dataset + search documents on a disposable
 * loopback PostgreSQL database for M08-E03 performance benchmarks.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  buildExpectedPerfComposeTopology,
  resolveDockerRuntime,
  validateDisposableDatabaseUrl,
  validateOwnedComposeTargets,
  validateReadinessPort,
  withTimeout,
} from "./perf-profiles.mjs";
import {
  inspectDockerSocketOwner,
  resolveDockerCli,
} from "./docker-runtime.mjs";
import { inspectAndValidatePerfFixtureResources } from "./teardown-perf-fixture.mjs";

const execFileAsync = promisify(execFile);
const CLEANUP_TIMEOUT_MS = 10_000;

async function main() {
  if (process.env.READINESS_PERF_CONFIRM !== "isolated-local-fixture") {
    throw new Error(
      "Set READINESS_PERF_CONFIRM=isolated-local-fixture to seed perf dataset",
    );
  }
  const fixtureId = process.env.READINESS_PERF_FIXTURE_ID?.trim() ?? "";
  const composeProject = process.env.READINESS_COMPOSE_PROJECT?.trim() ?? "";
  const readinessDir = process.env.READINESS_DIR?.trim() ?? "";
  const tlsPort = validateReadinessPort(
    process.env.READINESS_TLS_PORT ?? "",
    "READINESS_TLS_PORT",
  );
  const postgresPort = validateReadinessPort(
    process.env.READINESS_PG_PORT ?? "",
    "READINESS_PG_PORT",
  );
  const redisPort = validateReadinessPort(
    process.env.READINESS_REDIS_PORT ?? "",
    "READINESS_REDIS_PORT",
  );
  const expectedServices = buildExpectedPerfComposeTopology({
    fixtureId,
    composeProject,
    tlsPort,
    postgresPort,
    redisPort,
    readinessDir,
  });
  const dockerBinary = await resolveDockerCli();
  const dockerRuntime = await resolveDockerRuntime({
    env: process.env,
    dockerBinary,
    dockerCliResolver: resolveDockerCli,
    execFileAsync,
    ownerResolver: inspectDockerSocketOwner,
  });
  const targetCount = Number(process.env.READINESS_PERF_POST_COUNT ?? "800");
  if (
    !Number.isSafeInteger(targetCount) ||
    targetCount < 100 ||
    targetCount > 800
  ) {
    throw new Error(
      "READINESS_PERF_POST_COUNT must be an integer from 100 through 800",
    );
  }

  const { stdout: idsOutput } = await withTimeout(
    dockerRuntime.runDocker(
      [
        "ps",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${composeProject}`,
      ],
      { timeout: CLEANUP_TIMEOUT_MS },
    ),
    CLEANUP_TIMEOUT_MS + 1000,
    "Docker project inspection",
  );
  const ids = idsOutput.trim().split(/\s+/).filter(Boolean);
  if (ids.length === 0)
    throw new Error(
      "No running containers found for the disposable Compose project",
    );
  const { stdout: inspectOutput } = await withTimeout(
    dockerRuntime.runDocker(["inspect", ...ids], {
      timeout: CLEANUP_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    }),
    CLEANUP_TIMEOUT_MS + 1000,
    "Docker container inspection",
  );
  validateOwnedComposeTargets({
    fixtureId,
    composeProject,
    containers: JSON.parse(inspectOutput),
    targets: [
      {
        service: "postgres",
        host: "127.0.0.1",
        port: postgresPort,
        containerPort: 5432,
      },
      {
        service: "redis",
        host: "127.0.0.1",
        port: redisPort,
        containerPort: 6379,
      },
    ],
    expectedServices,
    requiredServices: ["api", "worker", "web", "crm"],
  });
  await inspectAndValidatePerfFixtureResources({
    dockerRuntime,
    fixtureId,
    composeProject,
    readinessDir,
    tlsPort,
    postgresPort,
    redisPort,
  });

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  validateDisposableDatabaseUrl(databaseUrl, {
    fixtureId,
    expectedPort: postgresPort,
  });
  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 5000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
  });
  try {
    const pubRes = await pool.query(
      "SELECT id FROM publications WHERE id = 'pub_default' LIMIT 1",
    );
    const pubId = pubRes.rows[0]?.id;
    if (!pubId) {
      throw new Error("pub_default must exist before seeding perf dataset");
    }

    const userRes = await pool.query(
      "SELECT id FROM users ORDER BY created_at ASC LIMIT 1",
    );
    const authorId = userRes.rows[0]?.id;
    if (!authorId) {
      throw new Error(
        "At least one user must exist before seeding perf dataset",
      );
    }

    const existingRes = await pool.query(
      "SELECT count(*)::int AS cnt FROM posts WHERE slug LIKE 'readiness-perf-%'",
    );
    const existing = existingRes.rows[0]?.cnt ?? 0;
    if (existing >= targetCount) {
      console.log(JSON.stringify({ seeded: 0, totalPerfPosts: existing }));
      return;
    }

    const bodyContent = JSON.stringify({
      schema: "vibress-studio",
      version: 1,
      editor: { lexicalVersion: "0.13.1" },
      root: {
        type: "root",
        version: 1,
        direction: "ltr",
        format: "",
        indent: 0,
        children: [
          {
            type: "paragraph",
            version: 1,
            direction: "ltr",
            format: "",
            indent: 0,
            children: [
              {
                type: "text",
                version: 1,
                detail: 0,
                format: 0,
                mode: "normal",
                style: "",
                text: "Vibress representative readiness performance fixture article body for M08-E03.",
              },
            ],
          },
        ],
      },
    });

    await pool.query("BEGIN");
    for (let i = existing + 1; i <= targetCount; i++) {
      const id = crypto.randomUUID();
      const slug = `readiness-perf-${i}`;
      const title = `Readiness Perf Article ${i}`;
      const excerpt = `Synthetic readiness benchmark article ${i}`;
      await pool.query(
        `INSERT INTO posts (id, publication_id, title, slug, excerpt, content, status, visibility, primary_author_id, created_by, updated_by, published_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'published', 'public', $7, $7, $7, NOW(), NOW(), NOW())
         ON CONFLICT DO NOTHING`,
        [id, pubId, title, slug, excerpt, bodyContent, authorId],
      );
      await pool.query(
        `INSERT INTO post_authors (post_id, user_id, sort_order, is_primary, created_at, publication_id)
         VALUES ($1, $2, 0, true, NOW(), $3)
         ON CONFLICT DO NOTHING`,
        [id, authorId, pubId],
      );
      await pool.query(
        `INSERT INTO search_documents (id, publication_id, entity_type, entity_id, locale, title, slug, url, body_text, searchable, updated_at)
         VALUES ($1, $2, 'post', $3, 'en', $4, $5, $6, $7, true, NOW())
         ON CONFLICT DO NOTHING`,
        [
          crypto.randomUUID(),
          pubId,
          id,
          title,
          slug,
          `/posts/${slug}`,
          "Vibress readiness performance fixture",
        ],
      );
    }
    await pool.query("COMMIT");

    const finalCount = await pool.query(
      "SELECT count(*)::int AS cnt FROM posts WHERE slug LIKE 'readiness-perf-%'",
    );
    console.log(
      JSON.stringify({
        seeded: targetCount - existing,
        totalPerfPosts: finalCount.rows[0]?.cnt ?? 0,
      }),
    );
  } catch (err) {
    await withTimeout(
      pool.query("ROLLBACK"),
      CLEANUP_TIMEOUT_MS,
      "Seed transaction rollback",
    ).catch(() => {});
    throw err;
  } finally {
    await withTimeout(pool.end(), CLEANUP_TIMEOUT_MS, "Seed database cleanup");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
