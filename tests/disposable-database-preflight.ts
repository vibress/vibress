const TEST_DATABASE_PREFLIGHT = "TEST_DATABASE_PREFLIGHT";
const LOCAL_CONFIRMATION = "I_CONFIRM_DISPOSABLE_LOCAL_DATABASE";

function reject(reason: string): never {
  throw new Error(`${TEST_DATABASE_PREFLIGHT}: ${reason}`);
}

function parseDatabaseUrl(raw: string | undefined): URL {
  if (!raw)
    return reject(
      "DATABASE_URL must be explicitly configured before tests start",
    );

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return reject("DATABASE_URL is not a valid PostgreSQL URL");
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname ||
    !url.port ||
    !url.username ||
    !url.password ||
    !url.pathname ||
    url.pathname === "/" ||
    url.search ||
    url.hash
  ) {
    return reject(
      "DATABASE_URL must be a complete PostgreSQL endpoint without query options",
    );
  }
  return url;
}

function matches(
  url: URL,
  host: string,
  port: string,
  database: string,
): boolean {
  return (
    url.hostname === host &&
    url.port === port &&
    url.pathname === `/${database}`
  );
}

/**
 * Validate the test database target without opening a socket. GitHub-hosted CI
 * may use only the disposable PostgreSQL endpoints declared in its workflow.
 * Local tests require a separate explicit endpoint and confirmation token;
 * the developer default port 5433 is never accepted locally.
 */
export function assertDisposableTestDatabaseEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): URL {
  const raw = env.DATABASE_URL;
  if (
    env.VIBRESS_TEST_DATABASE_URL !== undefined &&
    env.VIBRESS_TEST_DATABASE_URL !== raw
  ) {
    return reject("VIBRESS_TEST_DATABASE_URL and DATABASE_URL disagree");
  }
  const url = parseDatabaseUrl(raw);

  const githubHostedLinux =
    env.GITHUB_ACTIONS === "true" &&
    env.CI === "true" &&
    env.RUNNER_OS === "Linux" &&
    env.RUNNER_ENVIRONMENT === "github-hosted";
  if (githubHostedLinux) {
    if (
      matches(url, "127.0.0.1", "5433", "vibress") ||
      matches(url, "127.0.0.1", "56381", "m05_e01_disposable") ||
      matches(url, "postgres", "5432", "vibress")
    )
      return url;
    return reject(
      "GitHub-hosted tests may use only the workflow-owned PostgreSQL endpoint",
    );
  }

  if (
    env.M03_LOCAL_FIXTURE === "I_CONFIRM_ISOLATED_LINUX_CONTAINER" &&
    env.M03_PHYSICAL_COMPONENT === "1" &&
    matches(url, "127.0.0.1", "5433", "vibress")
  )
    return url;

  if (
    env.STUDIO_ISOLATED_TESTS === "1" &&
    env.VIBRESS_TEST_DATABASE_URL === raw &&
    url.hostname === "127.0.0.1" &&
    !["5432", "5433", "5434"].includes(url.port) &&
    /^\/studio_qa_[a-z0-9_]+$/.test(url.pathname)
  )
    return url;

  if (
    env.VIBRESS_TEST_LOCAL_DISPOSABLE_CONFIRMATION === LOCAL_CONFIRMATION &&
    env.VIBRESS_TEST_DATABASE_URL === raw &&
    matches(url, "127.0.0.1", "5434", "vibress")
  )
    return url;

  if (
    env.VIBRESS_DISPOSABLE_ONLY === "true" &&
    env.VIBRESS_TEST_DATABASE_URL === raw &&
    matches(url, "127.0.0.1", "56381", "m05_e01_disposable")
  )
    return url;

  return reject(
    "endpoint is not an authorized disposable test database; refusing connection",
  );
}

/** Vitest global setup entry that runs before the CMS migration/seed setup. */
export async function setup(): Promise<void> {
  assertDisposableTestDatabaseEndpoint();
}
