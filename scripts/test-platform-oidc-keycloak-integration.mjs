#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRunLabels,
  labelsToDockerArgs,
  registerCleanupHandlers,
  removeOwnedDisposableContainer,
} from "./lib/disposable-docker.mjs";

const keycloakImage = "quay.io/keycloak/keycloak@sha256:357829ec7c4693397533035092ad13b0644bcc95ded311f33a3738c4d9e9bdba";
const postgresImage = "postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d";
const suffix = randomBytes(5).toString("hex");
const keycloakName = `vibress-oidc-${suffix}`;
const postgresName = `vibress-oidc-pg-${suffix}`;
const adminUser = "oidc-test-admin";
const adminPassword = randomBytes(24).toString("hex");
const clientId = "vibress-oidc-test-client";
const clientSecret = randomBytes(32).toString("hex");
const user = "oidc-test-user";
const userPassword = randomBytes(24).toString("hex");
const postgresPassword = randomBytes(24).toString("hex");
const directory = mkdtempSync(join(tmpdir(), "vibress-oidc-keycloak-"));
let keycloakContainerId = null;
let postgresContainerId = null;
const runLabels = createRunLabels({
  suite: "oidc-keycloak-integration",
  runId: suffix,
});
const labelArgs = labelsToDockerArgs(runLabels);
const cleanup = registerCleanupHandlers(() => {
  const errors = [];
  if (postgresContainerId) {
    const res = removeOwnedDisposableContainer(postgresContainerId, suffix, {
      expectedContainerId: postgresContainerId,
    });
    if (!res.removed && res.reason !== "not-found") {
      errors.push(`postgres cleanup failed (${res.reason}): ${res.error || ""}`);
    }
    postgresContainerId = null;
  }
  if (keycloakContainerId) {
    const res = removeOwnedDisposableContainer(keycloakContainerId, suffix, {
      expectedContainerId: keycloakContainerId,
    });
    if (!res.removed && res.reason !== "not-found") {
      errors.push(`keycloak cleanup failed (${res.reason}): ${res.error || ""}`);
    }
    keycloakContainerId = null;
  }
  rmSync(directory, { recursive: true, force: true });
  if (errors.length > 0) {
    throw new Error(`Disposable OIDC cleanup errors:\n${errors.join("\n")}`);
  }
});

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status ?? "without status"}`);
  return result.stdout?.trim() ?? "";
}
function docker(args, capture = false) {
  const result = execFileSync("docker", args, { encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" });
  return typeof result === "string" ? result.trim() : "";
}
async function waitFor(check, label, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch { /* service is still starting */ }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  throw new Error(`${label} did not become ready`);
}
function reportKeycloakStartupFailure() {
  try {
    const target = keycloakContainerId || keycloakName;
    const logs = docker(["logs", "--tail", "120", target], true);
    const sanitized = [adminPassword, clientSecret, userPassword, postgresPassword]
      .reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), logs);
    if (sanitized) console.error(`Disposable Keycloak startup diagnostics:\n${sanitized}`);
  } catch {
    console.error("Disposable Keycloak container exited before startup diagnostics were available");
  }
}
function mappedPort(name, target) {
  const mapping = docker(["port", name, target], true).split(/\r?\n/)[0];
  const match = /127\.0\.0\.1:(\d+)$/.exec(mapping ?? "");
  if (!match) throw new Error(`Docker did not bind ${target} to IPv4 loopback`);
  return Number(match[1]);
}

let primaryError = null;
try {
  const realm = {
    realm: "vibress-test", enabled: true, accessTokenLifespan: 600,
    clients: [{
      clientId, name: "Disposable Vibress OIDC integration", enabled: true, protocol: "openid-connect",
      publicClient: false, secret: clientSecret, clientAuthenticatorType: "client-secret",
      standardFlowEnabled: true, directAccessGrantsEnabled: false, serviceAccountsEnabled: false,
      redirectUris: ["http://127.0.0.1/*"], webOrigins: ["http://127.0.0.1"],
      protocolMappers: [
        { name: "vibress-application", protocol: "openid-connect", protocolMapper: "oidc-hardcoded-claim-mapper", consentRequired: false,
          config: { "claim.name": "vib_application_id", "claim.value": "platform-reference", "jsonType.label": "String", "access.token.claim": "true", "id.token.claim": "false", "userinfo.token.claim": "false" } },
        { name: "vibress-installation", protocol: "openid-connect", protocolMapper: "oidc-hardcoded-claim-mapper", consentRequired: false,
          config: { "claim.name": "vib_installation_id", "claim.value": "reference-installation", "jsonType.label": "String", "access.token.claim": "true", "id.token.claim": "false", "userinfo.token.claim": "false" } },
        { name: "vibress-api-audience", protocol: "openid-connect", protocolMapper: "oidc-audience-mapper", consentRequired: false,
          config: { "included.client.audience": "vibress-api", "id.token.claim": "false", "access.token.claim": "true" } },
      ],
    }],
    users: [{ username: user, enabled: true, email: "oidc-test-user@example.test", emailVerified: true,
      firstName: "Disposable", lastName: "OIDC User", requiredActions: [],
      credentials: [{ type: "password", value: userPassword, temporary: false }] }],
  };
  const realmPath = join(directory, "vibress-test-realm.json");
  writeFileSync(realmPath, JSON.stringify(realm), { mode: 0o600 });
  // Keycloak runs under a different UID; the mode-0700 temp directory keeps
  // this container-readable realm file inaccessible to other host users.
  chmodSync(realmPath, 0o644);

  const boundKeycloakPort = process.env.OIDC_KEYCLOAK_PORT?.trim() || "";
  const boundPgPort = process.env.OIDC_PG_PORT?.trim() || "";
  const kcMapping = boundKeycloakPort ? `127.0.0.1:${boundKeycloakPort}:8080` : "127.0.0.1::8080";
  const pgMapping = boundPgPort ? `127.0.0.1:${boundPgPort}:5432` : "127.0.0.1::5432";

  keycloakContainerId = docker(["run", "-d", ...labelArgs, "--name", keycloakName,
    "-e", `KC_BOOTSTRAP_ADMIN_USERNAME=${adminUser}`, "-e", `KC_BOOTSTRAP_ADMIN_PASSWORD=${adminPassword}`,
    "-p", kcMapping, "-v", `${join(directory, "vibress-test-realm.json")}:/opt/keycloak/data/import/vibress-test-realm.json:ro`,
    keycloakImage, "start-dev", "--import-realm", "--verbose"], true);
  const keycloakPort = mappedPort(keycloakName, "8080/tcp");
  const issuer = `http://127.0.0.1:${keycloakPort}/realms/vibress-test`;
  try {
    await waitFor(async () => (await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "error" })).ok,
      "disposable Keycloak");
  } catch (error) {
    reportKeycloakStartupFailure();
    throw error;
  }

  postgresContainerId = docker(["run", "-d", ...labelArgs, "--name", postgresName,
    "-e", "POSTGRES_PASSWORD=" + postgresPassword,
    "-p", pgMapping, postgresImage], true);
  const postgresPort = mappedPort(postgresName, "5432/tcp");
  await waitFor(async () => docker(["exec", postgresName, "pg_isready", "-U", "postgres"], true).length > 0,
    "disposable PostgreSQL 16");

  const env = {
    ...process.env,
    VIBRESS_DISPOSABLE_ONLY: "true",
    VIBRESS_DISPOSABLE_PG16_URL: `postgresql://postgres:${postgresPassword}@127.0.0.1:${postgresPort}/postgres`,
    VIBRESS_DISPOSABLE_PG16_CONTAINER: postgresName,
    VIBRESS_OIDC_KEYCLOAK_ISSUER: issuer,
    VIBRESS_OIDC_KEYCLOAK_CONTAINER: keycloakName,
    VIBRESS_OIDC_KEYCLOAK_ADMIN_USER: adminUser,
    VIBRESS_OIDC_KEYCLOAK_ADMIN_PASSWORD: adminPassword,
    VIBRESS_OIDC_CLIENT_ID: clientId,
    VIBRESS_OIDC_CLIENT_SECRET: clientSecret,
    VIBRESS_OIDC_USER: user,
    VIBRESS_OIDC_USER_PASSWORD: userPassword,
  };
  run("pnpm", ["exec", "vitest", "run", "--config", "vitest.oidc-keycloak.config.mjs"], { env });
} catch (error) {
  primaryError = error;
  reportKeycloakStartupFailure();
  throw error;
} finally {
  try {
    await cleanup.run();
  } catch (cleanupError) {
    console.error("[oidc-keycloak] cleanup error:", cleanupError);
    if (!primaryError) throw cleanupError;
  } finally {
    cleanup.dispose();
  }
}
