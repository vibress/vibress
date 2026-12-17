import { execFileSync } from "node:child_process";

const postgresImage =
  "postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d";
const keycloakImage =
  "quay.io/keycloak/keycloak@sha256:357829ec7c4693397533035092ad13b0644bcc95ded311f33a3738c4d9e9bdba";

function reject(): never {
  throw new Error(
    "OIDC_DATABASE_PREFLIGHT: disposable PostgreSQL and Keycloak fixture identity is invalid",
  );
}

function inspect(name: string, format: string): string {
  try {
    return execFileSync("docker", ["inspect", "--format", format, name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return reject();
  }
}

function mappedPort(name: string, target: string): string {
  try {
    return execFileSync("docker", ["port", name, target], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return reject();
  }
}

export async function setup(): Promise<void> {
  const pgName = process.env.VIBRESS_DISPOSABLE_PG16_CONTAINER;
  const keycloakName = process.env.VIBRESS_OIDC_KEYCLOAK_CONTAINER;
  const suffix = /^vibress-oidc-pg-([a-f0-9]{10})$/.exec(pgName ?? "")?.[1];
  if (
    !suffix ||
    keycloakName !== `vibress-oidc-${suffix}` ||
    process.env.VIBRESS_DISPOSABLE_ONLY !== "true"
  ) {
    return reject();
  }

  let databaseUrl: URL;
  let issuer: URL;
  try {
    databaseUrl = new URL(process.env.VIBRESS_DISPOSABLE_PG16_URL ?? "");
    issuer = new URL(process.env.VIBRESS_OIDC_KEYCLOAK_ISSUER ?? "");
  } catch {
    return reject();
  }
  if (
    databaseUrl.protocol !== "postgresql:" ||
    databaseUrl.hostname !== "127.0.0.1" ||
    !databaseUrl.port ||
    databaseUrl.username !== "postgres" ||
    !databaseUrl.password ||
    databaseUrl.pathname !== "/postgres" ||
    databaseUrl.search ||
    databaseUrl.hash ||
    issuer.protocol !== "http:" ||
    issuer.hostname !== "127.0.0.1" ||
    !issuer.port ||
    issuer.pathname !== "/realms/vibress-test" ||
    issuer.search ||
    issuer.hash
  ) {
    return reject();
  }

  if (
    inspect(pgName, "{{.Config.Image}}") !== postgresImage ||
    inspect(keycloakName, "{{.Config.Image}}") !== keycloakImage ||
    mappedPort(pgName, "5432/tcp") !== `127.0.0.1:${databaseUrl.port}` ||
    mappedPort(keycloakName, "8080/tcp") !== `127.0.0.1:${issuer.port}`
  ) {
    return reject();
  }
}
