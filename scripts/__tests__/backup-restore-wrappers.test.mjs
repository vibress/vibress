// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import zlib from "node:zlib";
import { repoRootFromModule } from "../platform/inventory/repository-inventory.mjs";

const repoRoot = repoRootFromModule();
const scriptsDir = path.join(repoRoot, "scripts");
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createBackupArchive(dir, filename = "vibress_backup_20261214_120000.sql.gz") {
  const sql = [
    "-- PostgreSQL database dump",
    "SET statement_timeout = 0;",
    "SET client_encoding = 'UTF8';",
    "CREATE TABLE public.healthcheck (id integer PRIMARY KEY);",
    "INSERT INTO public.healthcheck (id) VALUES (1);",
    "",
  ].join("\n");
  const gz = zlib.gzipSync(Buffer.from(sql, "utf8"));
  const archivePath = path.join(dir, filename);
  fs.writeFileSync(archivePath, gz);
  const sha256 = crypto.createHash("sha256").update(gz).digest("hex");
  return { archivePath, filename, sha256 };
}

function runScript(scriptPath, args = [], envOverrides = {}) {
  return spawnSync("bash", [scriptPath, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: "development",
      ENV_FILE: "/dev/null",
      ...envOverrides,
    },
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("backup and restore wrapper consolidation", () => {
  it("passes bash -n syntax validation for all backup and restore scripts", () => {
    const result = spawnSync(
      "bash",
      [
        "-n",
        path.join(scriptsDir, "backup.sh"),
        path.join(scriptsDir, "restore.sh"),
        path.join(scriptsDir, "backup-database.sh"),
        path.join(scriptsDir, "restore-database.sh"),
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  describe("scripts/restore.sh .sha256 verification", () => {
    it("rejects missing explicit env files before contacting the restore target", () => {
      const dir = makeTempDir("vibress-restore-missing-env-");
      const { archivePath, filename, sha256 } = createBackupArchive(dir);
      fs.writeFileSync(`${archivePath}.sha256`, `${sha256}  ${filename}\n`);
      const missingEnvFile = path.join(dir, "missing.env");
      const stubBin = path.join(dir, "bin");
      const targetContactLog = path.join(dir, "target-contacted");
      fs.mkdirSync(stubBin);

      for (const command of ["docker", "pg_isready", "psql"]) {
        const stubPath = path.join(stubBin, command);
        fs.writeFileSync(
          stubPath,
          `#!/usr/bin/env bash\nprintf '%s\\n' '${command}' >> "$RESTORE_TARGET_CONTACT_LOG"\nexit 1\n`,
        );
        fs.chmodSync(stubPath, 0o755);
      }

      const invocations = [
        {
          args: [archivePath, "--env-file", missingEnvFile, "--confirm"],
          envFile: undefined,
        },
        {
          args: [archivePath, "--confirm"],
          envFile: missingEnvFile,
        },
      ];

      for (const [index, invocation] of invocations.entries()) {
        const contactLog = `${targetContactLog}-${index}`;
        const result = runScript(path.join(scriptsDir, "restore.sh"), invocation.args, {
          ENV_FILE: invocation.envFile,
          PATH: `${stubBin}${path.delimiter}${process.env.PATH}`,
          POSTGRES_DB: "vibress",
          POSTGRES_HOST: "127.0.0.1",
          RESTORE_TARGET_CONTACT_LOG: contactLog,
        });

        expect(result.status).toBe(1);
        expect(fs.existsSync(contactLog)).toBe(false);
        expect(result.stderr).toContain("Environment file not found");
      }
    });

    it("accepts basename-format .sha256 checksum files", () => {
      const dir = makeTempDir("vibress-restore-basename-");
      const { archivePath, filename, sha256 } = createBackupArchive(dir);
      fs.writeFileSync(`${archivePath}.sha256`, `${sha256}  ${filename}\n`);

      const result = runScript(path.join(scriptsDir, "restore.sh"), [archivePath], {
        POSTGRES_HOST: "127.0.0.1",
      });

      expect(result.stdout).toContain("Database SHA-256 integrity checksum verified successfully.");
      expect(result.stdout).toContain("Database archive format and SQL structure verified.");
      expect(result.stderr).toContain("Destructive restore requires explicit confirmation");
      expect(result.status).toBe(1);
    });

    it("accepts legacy path-prefixed .sha256 checksum files", () => {
      for (const prefix of ["./backups/", "/var/backups/vibress/", "*./backups/"]) {
        const dir = makeTempDir("vibress-restore-legacy-");
        const { archivePath, filename, sha256 } = createBackupArchive(dir);
        fs.writeFileSync(`${archivePath}.sha256`, `${sha256}  ${prefix}${filename}\n`);

        const result = runScript(path.join(scriptsDir, "restore.sh"), [archivePath], {
          POSTGRES_HOST: "127.0.0.1",
        });

        expect(result.stdout).toContain("Database SHA-256 integrity checksum verified successfully.");
        expect(result.stdout).toContain("Database archive format and SQL structure verified.");
        expect(result.stderr).toContain("Destructive restore requires explicit confirmation");
        expect(result.status).toBe(1);
      }
    });

    it("rejects tampered archives whose SHA-256 does not match (fail closed)", () => {
      const dir = makeTempDir("vibress-restore-tampered-");
      const { archivePath, filename } = createBackupArchive(dir);
      const wrongHash = "0".repeat(64);
      fs.writeFileSync(`${archivePath}.sha256`, `${wrongHash}  ./backups/${filename}\n`);

      const result = runScript(path.join(scriptsDir, "restore.sh"), [archivePath], {
        POSTGRES_HOST: "127.0.0.1",
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Checksum verification FAILED");
      expect(result.stdout).not.toContain("Database archive format and SQL structure verified.");
    });

    it("rejects malformed or mismatched-filename .sha256 files (fail closed)", () => {
      const dir = makeTempDir("vibress-restore-malformed-");
      const { archivePath, filename, sha256 } = createBackupArchive(dir);

      const malformedCases = [
        "",
        "not-a-valid-sha256  " + filename + "\n",
        `${sha256.slice(0, 63)}  ${filename}\n`,
        `${sha256}  ./backups/different_file.sql.gz\n`,
        `${sha256}  ${filename}\n${sha256}  ${filename}\n`,
      ];

      for (const contents of malformedCases) {
        fs.writeFileSync(`${archivePath}.sha256`, contents);
        const result = runScript(path.join(scriptsDir, "restore.sh"), [archivePath], {
          POSTGRES_HOST: "127.0.0.1",
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Checksum verification FAILED");
      }
    });
  });

  describe("deprecated compatibility wrappers", () => {
    it("scripts/backup-database.sh emits deprecation notice to stderr and forwards BACKUP_DIR and arguments", () => {
      const dir = makeTempDir("vibress-backup-wrapper-");
      const wrapperCopy = path.join(dir, "backup-database.sh");
      const stubBackup = path.join(dir, "backup.sh");

      fs.copyFileSync(path.join(scriptsDir, "backup-database.sh"), wrapperCopy);
      fs.chmodSync(wrapperCopy, 0o755);
      fs.writeFileSync(
        stubBackup,
        [
          "#!/usr/bin/env bash",
          'printf "ARGS=%s\\n" "$*"',
          'printf "ARGC=%d\\n" "$#"',
          'printf "BACKUP_DIR_DEFAULT=%s\\n" "${BACKUP_DIR_DEFAULT:-}"',
        ].join("\n") + "\n",
      );
      fs.chmodSync(stubBackup, 0o755);

      const withEnvOnly = runScript(wrapperCopy, [], {
        BACKUP_DIR: "/tmp/vibress-legacy-backups",
        BACKUP_DIR_DEFAULT: "",
      });
      expect(withEnvOnly.status).toBe(0);
      expect(withEnvOnly.stderr).toContain("scripts/backup-database.sh is deprecated");
      expect(withEnvOnly.stderr).toContain("scripts/backup.sh");
      expect(withEnvOnly.stdout).toContain("ARGS=/tmp/vibress-legacy-backups");
      expect(withEnvOnly.stdout).toContain("ARGC=1");

      const withEnvAndFlags = runScript(wrapperCopy, ["--with-content"], {
        BACKUP_DIR: "/tmp/vibress-legacy-backups",
        BACKUP_DIR_DEFAULT: "",
      });
      expect(withEnvAndFlags.status).toBe(0);
      expect(withEnvAndFlags.stderr).toContain("scripts/backup-database.sh is deprecated");
      expect(withEnvAndFlags.stdout).toContain("ARGS=--with-content");
      expect(withEnvAndFlags.stdout).toContain("BACKUP_DIR_DEFAULT=/tmp/vibress-legacy-backups");

      const withPositionalArgs = runScript(wrapperCopy, ["/tmp/explicit-dir", "--with-content"], {
        BACKUP_DIR: "",
        BACKUP_DIR_DEFAULT: "",
      });
      expect(withPositionalArgs.status).toBe(0);
      expect(withPositionalArgs.stdout).toContain("ARGS=/tmp/explicit-dir --with-content");
      expect(withPositionalArgs.stdout).toContain("ARGC=2");
    });

    it("scripts/backup-database.sh preserves production guards from scripts/backup.sh", () => {
      const result = runScript(path.join(scriptsDir, "backup-database.sh"), [], {
        NODE_ENV: "production",
        COMPOSE_FILE: "compose.dev.yml",
        BACKUP_DIR: makeTempDir("vibress-backup-prod-guard-"),
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/backup-database.sh is deprecated");
      expect(result.stderr).toContain("Environment mismatch detected");
    });

    it("scripts/restore-database.sh emits deprecation notice to stderr and preserves restore.sh invariants", () => {
      const dir = makeTempDir("vibress-restore-wrapper-");
      const { archivePath, filename, sha256 } = createBackupArchive(dir);
      fs.writeFileSync(`${archivePath}.sha256`, `${sha256}  ./backups/${filename}\n`);

      const devResult = runScript(path.join(scriptsDir, "restore-database.sh"), [archivePath], {
        POSTGRES_HOST: "127.0.0.1",
      });

      expect(devResult.status).toBe(1);
      expect(devResult.stderr).toContain("scripts/restore-database.sh is deprecated");
      expect(devResult.stderr).toContain("scripts/restore.sh");
      expect(devResult.stdout).toContain("Database SHA-256 integrity checksum verified successfully.");
      expect(devResult.stderr).toContain("Destructive restore requires explicit confirmation");

      const prodResult = runScript(
        path.join(scriptsDir, "restore-database.sh"),
        [archivePath, "--confirm"],
        {
          NODE_ENV: "production",
          POSTGRES_HOST: "127.0.0.1",
        },
      );

      expect(prodResult.status).toBe(1);
      expect(prodResult.stderr).toContain("scripts/restore-database.sh is deprecated");
      expect(prodResult.stderr).toContain(
        "restoring unverified backups without an authenticated manifest is forbidden",
      );
    });

    it("scripts/restore.sh revokes CREATE on public schema from PUBLIC instead of granting ALL", () => {
      const dir = makeTempDir("vibress-restore-schema-acl-");
      const { archivePath, filename, sha256 } = createBackupArchive(dir);
      fs.writeFileSync(`${archivePath}.sha256`, `${sha256}  ${filename}\n`);
      const stubBin = path.join(dir, "bin");
      const sqlCapture = path.join(dir, "captured.sql");
      fs.mkdirSync(stubBin);

      fs.writeFileSync(
        path.join(stubBin, "psql"),
        `#!/usr/bin/env bash
for arg in "$@"; do
  if [ "$arg" = "-" ]; then
    cat > "$CAPTURE_SQL"
    exit 0
  fi
done
echo "1"
`,
      );
      fs.chmodSync(path.join(stubBin, "psql"), 0o755);

      const result = runScript(path.join(scriptsDir, "restore.sh"), [archivePath, "vibress_test_restore", "--confirm"], {
        PATH: `${stubBin}${path.delimiter}${process.env.PATH}`,
        POSTGRES_HOST: "127.0.0.1",
        POSTGRES_USER: "vibress_owner",
        CAPTURE_SQL: sqlCapture,
      });

      expect(result.status).toBe(0);
      const captured = fs.readFileSync(sqlCapture, "utf8");
      expect(captured).toContain('GRANT ALL ON SCHEMA public TO "vibress_owner";');
      expect(captured).toContain("REVOKE CREATE ON SCHEMA public FROM PUBLIC;");
      expect(captured).toContain("REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC");
      expect(captured).toContain("pg_trgm");
      expect(captured.toLowerCase()).not.toContain("grant all on schema public to public");
      expect(result.stdout).toContain("node dist/migrate.js");
    });
  });
});
