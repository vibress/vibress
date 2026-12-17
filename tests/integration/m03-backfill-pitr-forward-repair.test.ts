// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertRestoreTargetForkBinding } from "../../packages/database/src/platform-schema-backfill-recovery-evidence";
import {
  buildRestoreControllerObservationFromEvidence,
  closeDbPool,
  collectTrustedBackfillRestoreEvidence,
  computeBackfillRowsDigest,
  executeBackfillRecoveryRepair,
  executeTransactionalBackfill,
  planBackfillRecovery,
  reconcileUncertainBackfillCommit,
  runMigrations,
  signRestoreControllerRecord,
} from "../../packages/database/src/index";
import { asApplicationId, asInstallationId } from "../../packages/platform-kernel/src/index";
import { compileProvisioningContract, compileResourceSchema, createSchemaManifest } from "../../packages/schema-engine/src/index";
import { ExternalBackfillLedger, ObjectStoreRecoveryAuthority } from "../../packages/security/src/index";
import { S3StorageProvider } from "../../packages/storage-s3/src/index";
import { startCommitAckDropProxy } from "../../scripts/platform/m03-s03-fault/pg-wire-proxy";

const requireFromStorageS3 = createRequire(path.resolve(process.cwd(), "packages/storage-s3/package.json"));
const { CreateBucketCommand, PutObjectLockConfigurationCommand, S3Client } = requireFromStorageS3("@aws-sdk/client-s3") as {
  CreateBucketCommand: new (input: { Bucket: string; ObjectLockEnabledForBucket?: boolean }) => unknown;
  PutObjectLockConfigurationCommand: new (input: unknown) => unknown;
  S3Client: new (config: unknown) => { send(command: unknown): Promise<unknown> };
};

const s3Endpoint = process.env.RECOVERY_AUTHORITY_S3_ENDPOINT;
const enabled =
  process.env.VIBRESS_DISPOSABLE_ONLY === "true" &&
  process.env.RECOVERY_AUTHORITY_S3_DISPOSABLE === "YES" &&
  Boolean(s3Endpoint) &&
  ["127.0.0.1", "localhost", "::1"].includes(new URL(s3Endpoint!).hostname);

describe("M03 restore target timeline binding", () => {
  it("accepts the named target and timeline fork within the restore-point record", () => {
    expect(() => assertRestoreTargetForkBinding({
      targetMarkerLsn: "16/C0",
      restoreTargetLsn: "16/C8",
      forkLsn: "16/C4",
    })).not.toThrow();
  });

  it("rejects a timeline fork before the named restore target", () => {
    expect(() => assertRestoreTargetForkBinding({
      targetMarkerLsn: "16/C0",
      restoreTargetLsn: "16/C8",
      forkLsn: "16/BF",
    })).toThrow("M03_RESTORE_EVIDENCE_REFUSED:RESTORE_TARGET_LSN_MISMATCH");
  });

  it("rejects a timeline fork outside the restore-point record", () => {
    expect(() => assertRestoreTargetForkBinding({
      targetMarkerLsn: "16/C0",
      restoreTargetLsn: "16/C8",
      forkLsn: "16/1C9",
    })).toThrow("M03_RESTORE_EVIDENCE_REFUSED:RESTORE_TARGET_LSN_MISMATCH");
  });
});

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readDockerLogs(container: string): string {
  const res = spawnSync("docker", ["logs", container], { encoding: "utf8" });
  return `${res.stdout ?? ""}${res.stderr ?? ""}`;
}

function waitForPostgres(container: string, dbName: string, requireInitComplete = false): void {
  for (let i = 0; i < 120; i++) {
    const running = execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", container], { encoding: "utf8" }).trim();
    const logs = readDockerLogs(container);
    if (running !== "true") {
      throw new Error(`PostgreSQL container ${container} exited:\n${logs}`);
    }
    const initDone = !requireInitComplete || logs.includes("PostgreSQL init process complete; ready for start up.");
    if (initDone && logs.includes("database system is ready to accept connections")) {
      try {
        execFileSync("docker", ["exec", container, "pg_isready", "-U", "vibress", "-d", dbName], { stdio: "ignore" });
        return;
      } catch {
        // retry
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  const logs = readDockerLogs(container);
  throw new Error(`Timed out waiting for PostgreSQL container ${container}:\n${logs}`);
}

function createPgToolWrappers(binDir: string, container: string): { pgVerifybackupPath: string; pgControldataPath: string; pgWaldumpPath: string } {
  const wrap = (name: string) => {
    const toolPath = path.join(binDir, name);
    writeFileSync(
      toolPath,
      `#!/usr/bin/env bash\nset -euo pipefail\nexec docker exec "${container}" "/usr/lib/postgresql/16/bin/${name}" "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(toolPath, 0o755);
    return toolPath;
  };
  return {
    pgVerifybackupPath: wrap("pg_verifybackup"),
    pgControldataPath: wrap("pg_controldata"),
    pgWaldumpPath: wrap("pg_waldump"),
  };
}

describe.skipIf(!enabled)("M03 D-02 real PG16 PITR forward repair & transactional backfill writer", () => {
  const suffix = randomBytes(4).toString("hex");
  const primaryContainer = `swarm_a02_d02_pri_${suffix}`;
  const restoredContainer = `swarm_a02_d02_res_${suffix}`;
  const primaryPort = 55122;
  const restoredPort = 55123;
  const dbName = `vibress_s03_d02_${suffix}`;
  const installationId = `inst_d02_${suffix}`;
  const applicationId = `app_d02_${suffix}`;
  const tenantA = `tenant_a_${suffix}`;
  const tenantB = `tenant_b_${suffix}`;
  const operatorRole = `d02_op_${suffix}`;
  const runtimeRole = `d02_rt_${suffix}`;
  const rolePassword = randomBytes(16).toString("hex");
  const bucket = `d02-pitr-${suffix}`;
  const tmpRoot = realpathSync(mkdtempSync("/tmp/a02_d02_pitr_"));
  const walDir = path.join(tmpRoot, "wal");
  const backupDir = path.join(tmpRoot, "backup");
  const restoreDir = path.join(tmpRoot, "restore");
  const binDir = path.join(tmpRoot, "bin");
  const controllerKeys = generateKeyPairSync("ed25519");
  const initialEpoch = randomUUID();
  const freshEpoch = randomUUID();

  beforeAll(() => {
    mkdirSync(walDir, { recursive: true, mode: 0o777 });
    mkdirSync(backupDir, { recursive: true, mode: 0o777 });
    mkdirSync(restoreDir, { recursive: true, mode: 0o777 });
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    chmodSync(tmpRoot, 0o777);
    chmodSync(walDir, 0o777);
    chmodSync(backupDir, 0o777);
    chmodSync(restoreDir, 0o777);

    execFileSync("docker", [
      "run", "-d", "--name", primaryContainer,
      "-p", `127.0.0.1:${primaryPort}:5432`,
      "-e", "POSTGRES_USER=vibress",
      "-e", "POSTGRES_PASSWORD=vibress",
      "-e", `POSTGRES_DB=${dbName}`,
      "-v", `${walDir}:${walDir}`,
      "-v", `${backupDir}:${backupDir}`,
      "postgres:16.16",
      "-c", "wal_level=replica",
      "-c", "archive_mode=on",
      "-c", `archive_command=cp %p ${walDir}/%f`,
      "-c", "fsync=off",
    ], { stdio: "ignore" });
    waitForPostgres(primaryContainer, dbName, true);
  });

  afterAll(() => {
    for (const name of [restoredContainer, primaryContainer]) {
      try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" }); } catch { /* ignore */ }
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("executes BACKFILL, rewinds via PG16 PITR, verifies pg_verifybackup/pg_waldump, and completes forward repair on timeline 2", async () => {
    const primaryUrl = `postgresql://vibress:vibress@127.0.0.1:${primaryPort}/${dbName}`;
    const savedDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = primaryUrl;
    try {
      await runMigrations(primaryUrl);
    } finally {
      await closeDbPool();
      if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = savedDatabaseUrl;
    }

    const compiledIr = compileResourceSchema([{
      id: "d02_records",
      installationId: asInstallationId(installationId),
      applicationId: asApplicationId(applicationId),
      ownership: "tenant",
      fields: [
        { id: "status", type: "text", required: true },
        { id: "title", type: "text", required: true },
      ],
    }], {
      installationId: asInstallationId(installationId),
      applicationId: asApplicationId(applicationId),
    });
    const manifest = createSchemaManifest(compiledIr);
    const admin = new Client({ connectionString: primaryUrl });
    admin.on("error", () => undefined);
    await admin.connect();
    let databaseOid: string;
    let systemIdentifier: string;
    const physical = compileProvisioningContract(manifest, {
      installationId: asInstallationId(installationId),
      applicationId: asApplicationId(applicationId),
    });
    const targetTable = `public.${manifest.resources[0]!.tableName}`;

    const row1 = "00000000-0000-4000-8000-000000000011";
    const row2 = "00000000-0000-4000-8000-000000000022";
    const rowB = "00000000-0000-4000-8000-000000000099";
    const rowIds = [row1, row2];

    try {
      const quotedTargetTable = `public.${admin.escapeIdentifier(manifest.resources[0]!.tableName)}`;
      await admin.query(`
        CREATE TABLE ${quotedTargetTable} (
          id uuid PRIMARY KEY,
          tenant_id text NOT NULL,
          title text NOT NULL,
          status text NOT NULL
        );
        ALTER TABLE ${quotedTargetTable} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE ${quotedTargetTable} FORCE ROW LEVEL SECURITY;
        CREATE POLICY d02_records_tenant_isolation ON ${quotedTargetTable}
          USING (tenant_id = current_setting('vibress.tenant_id', true))
          WITH CHECK (tenant_id = current_setting('vibress.tenant_id', true));
      `);

      const escapeId = (v: string) => admin.escapeIdentifier(v);
      const escapeLit = (v: string) => admin.escapeLiteral(v);
      await admin.query(`CREATE ROLE ${escapeId(operatorRole)} LOGIN PASSWORD ${escapeLit(rolePassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
      await admin.query(`CREATE ROLE ${escapeId(runtimeRole)} LOGIN PASSWORD ${escapeLit(rolePassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);

      await admin.query(
        `INSERT INTO public.platform_applications (id, name)
         VALUES ($1, $2)`,
        [applicationId, `App ${suffix}`],
      );
      await admin.query(
        `INSERT INTO public.platform_installations (id, application_id, environment)
         VALUES ($1, $2, 'test')`,
        [installationId, applicationId],
      );
      await admin.query(
        `INSERT INTO public.platform_schema_registry (installation_id, application_id, environment, database_name, operator_role, runtime_role, manifest, manifest_digest)
         VALUES ($1, $2, 'test', $3, $4, $5, $6, $7)`,
        [installationId, applicationId, dbName, operatorRole, runtimeRole, JSON.stringify(manifest), manifest.digest],
      );

      await admin.query(`SELECT public.platform_schema_enroll_backfill_operator_v1($1)`, [installationId]);
      await admin.query(`GRANT SELECT ON public.platform_schema_registry TO ${escapeId(operatorRole)}`);
      await admin.query(`GRANT SELECT, INSERT, UPDATE ON ${quotedTargetTable} TO ${escapeId(operatorRole)}, ${escapeId(runtimeRole)}`);

      await admin.query(
        `INSERT INTO public.platform_schema_backfill_recovery_epochs (installation_id, epoch_id, proof_digest, protocol_state)
         VALUES ($1, $2::uuid, $3, 'FENCED')`,
        [installationId, initialEpoch, "0".repeat(64)],
      );
      await admin.query(
        `UPDATE public.platform_schema_backfill_recovery_epochs
            SET protocol_state = 'ACTIVE'
          WHERE installation_id = $1`,
        [installationId],
      );

      await admin.query("SELECT set_config('vibress.tenant_id', $1, false)", [tenantA]);
      await admin.query(
        `INSERT INTO ${quotedTargetTable} (id, tenant_id, title, status) VALUES
         ($1::uuid, $2, 'Title 1', 'draft'),
         ($3::uuid, $2, 'Title 2', 'draft')`,
        [row1, tenantA, row2],
      );
      await admin.query("SELECT set_config('vibress.tenant_id', $1, false)", [tenantB]);
      await admin.query(
        `INSERT INTO ${quotedTargetTable} (id, tenant_id, title, status) VALUES
         ($1::uuid, $2, 'Other Tenant', 'untouched')`,
        [rowB, tenantB],
      );

      const idRes = await admin.query<{
        databaseOid: string;
        systemIdentifier: string;
      }>(
        `SELECT d.oid::text AS "databaseOid",
                (pg_catalog.pg_control_system()).system_identifier::text AS "systemIdentifier"
           FROM pg_catalog.pg_database d WHERE d.datname = current_database()`,
      );
      databaseOid = idRes.rows[0]!.databaseOid;
      systemIdentifier = idRes.rows[0]!.systemIdentifier;
    } finally {
      await admin.end().catch(() => undefined);
    }

    const region = process.env.RECOVERY_AUTHORITY_S3_REGION ?? "us-east-1";
    const accessKeyId = process.env.RECOVERY_AUTHORITY_S3_ACCESS_KEY ?? "recovery-test";
    const secretAccessKey = process.env.RECOVERY_AUTHORITY_S3_SECRET_KEY ?? "recovery-test-secret";
    const s3Client = new S3Client({
      endpoint: s3Endpoint!,
      region,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    await s3Client.send(new CreateBucketCommand({ Bucket: bucket, ObjectLockEnabledForBucket: true }));
    await s3Client.send(new PutObjectLockConfigurationCommand({
      Bucket: bucket,
      ObjectLockConfiguration: {
        ObjectLockEnabled: "Enabled",
        Rule: { DefaultRetention: { Mode: "COMPLIANCE", Years: 10 } },
      },
    }));
    const s3 = new S3StorageProvider({
      providerType: "minio",
      endpoint: s3Endpoint!,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
    });

    const identity = {
      installationId,
      applicationId,
      databaseName: dbName,
      databaseOid,
      systemIdentifier,
      postgresMajor: 16 as const,
    };
    const authorityKeys = generateKeyPairSync("ed25519");
    const ledgerKeys = generateKeyPairSync("ed25519");
    const spkiDigest = (pub: ReturnType<typeof generateKeyPairSync>["publicKey"]) =>
      createHash("sha256").update(pub.export({ type: "spki", format: "der" })).digest("hex");

    const ledgerId = randomUUID();
    const authority = new ObjectStoreRecoveryAuthority(
      s3,
      {
        identity,
        issuerId: "d02_authority",
        keyId: spkiDigest(authorityKeys.publicKey),
        ledgerId,
        initialEpoch,
        restoreControllerKeyId: spkiDigest(controllerKeys.publicKey),
      },
      authorityKeys.privateKey,
      authorityKeys.publicKey,
      `recovery-authority/${suffix}`,
      controllerKeys.publicKey,
    );
    await authority.initialize();

    const ledger = new ExternalBackfillLedger(
      s3,
      {
        ledgerId,
        installationId,
        applicationId,
        databaseName: dbName,
        systemIdentifier,
        epoch: initialEpoch,
      },
      ledgerKeys.privateKey,
      ledgerKeys.publicKey,
      `backfill-ledger/${suffix}`,
    );
    await ledger.initialize();

    // Take base backup BEFORE BACKFILL.
    const backupTarget = path.join(backupDir, "base");
    execFileSync("docker", [
      "exec", "-u", "postgres", primaryContainer,
      "pg_basebackup", "-U", "vibress", "-D", backupTarget, "--format=plain", "--checkpoint=fast", "--wal-method=none", "--no-sync",
    ], { stdio: "ignore" });

    // Create restore point BEFORE BACKFILL.
    const restoreTargetName = `d02_rp_${suffix}`;
    const admin2 = new Client({ connectionString: primaryUrl });
    await admin2.connect();
    const rpRes = await admin2.query<{ lsn: string; ts: string }>(
      "SELECT pg_catalog.pg_create_restore_point($1)::text AS lsn, clock_timestamp()::text AS ts",
      [restoreTargetName],
    );
    const restoreTargetLsn = rpRes.rows[0]!.lsn;
    const restoreTargetTime = new Date().toISOString();
    await admin2.end();

    const observeTargetState = async (tx: Client, ids: readonly string[]) => {
      const escapedTable = `public.${tx.escapeIdentifier(manifest.resources[0]!.tableName)}`;
      const targetRes = await tx.query<{ id: string; status: string }>(
        `SELECT id::text, status FROM ${escapedTable}
          WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC`,
        [tenantA, [...ids]],
      );
      const titlesRes = await tx.query<{ id: string; title: string }>(
        `SELECT id::text, title FROM ${escapedTable}
          WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC`,
        [tenantA, [...ids]],
      );
      return {
        rows: targetRes.rows.map(r => ({ id: r.id, value: r.status })),
        unchangedDataDigest: sha256Text(JSON.stringify(titlesRes.rows)),
      };
    };

    const opUrl = `postgresql://${operatorRole}:${rolePassword}@127.0.0.1:${primaryPort}/${dbName}`;
    const opPrimary = new Client({ connectionString: opUrl });
    opPrimary.on("error", () => undefined);
    await opPrimary.connect();
    const backfillOpId = randomUUID();
    const backfillResult = await executeTransactionalBackfill({
      operatorClient: opPrimary,
      authority,
      ledger,
      operationId: backfillOpId,
      approvalId: randomUUID(),
      installationId,
      applicationId,
      databaseName: dbName,
      tenantId: tenantA,
      resourceId: "d02_records",
      tableName: targetTable,
      column: "status",
      targetValue: "published",
      rowIds,
      manifestDigest: manifest.digest,
      physicalDigest: physical.digest,
      expectedEpoch: initialEpoch,
      observeTargetState: (tx, ids) => observeTargetState(tx as Client, ids),
    });
    await opPrimary.end();

    // Archive WAL including BACKFILL commit.
    const admin3 = new Client({ connectionString: primaryUrl });
    await admin3.connect();
    await admin3.query("SELECT pg_catalog.pg_switch_wal()");
    await admin3.end();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);

    // Stop primary, restore to restoreTargetName (rewinding BACKFILL!), and promote on timeline 2.
    execFileSync("docker", ["rm", "-f", primaryContainer], { stdio: "ignore" });
    const restoredPgdata = path.join(restoreDir, "pgdata");
    execFileSync("cp", ["-a", backupTarget, restoredPgdata]);
    chmodSync(restoredPgdata, 0o700);
    writeFileSync(path.join(restoredPgdata, "recovery.signal"), "");
    writeFileSync(
      path.join(restoredPgdata, "postgresql.auto.conf"),
      `${readFileSync(path.join(restoredPgdata, "postgresql.auto.conf"), "utf8")}
restore_command = 'cp ${walDir}/%f %p'
archive_mode = on
archive_command = 'cp %p ${walDir}/%f'
recovery_target_name = '${restoreTargetName}'
recovery_target_action = 'promote'
`,
    );

    execFileSync("docker", [
      "run", "-d", "--name", restoredContainer,
      "-u", "postgres",
      "--entrypoint", "postgres",
      "-p", `127.0.0.1:${restoredPort}:5432`,
      "-v", `${walDir}:${walDir}`,
      "-v", `${backupDir}:${backupDir}:ro`,
      "-v", `${restoreDir}:${restoreDir}`,
      "postgres:16.16",
      "-D", restoredPgdata,
      "-c", "fsync=off",
    ], { stdio: "ignore" });
    waitForPostgres(restoredContainer, dbName, false);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);

    // Ensure 00000002.history is present in walDir (pg_wal/00000002.history is archived on promotion or copyable if archiver lagged 100ms).
    const historyInWal = path.join(walDir, "00000002.history");
    const historyInPgWal = path.join(restoredPgdata, "pg_wal", "00000002.history");
    try { readFileSync(historyInWal); } catch { copyFileSync(historyInPgWal, historyInWal); }

    const restoreLogPath = path.join(tmpRoot, "restore.log");
    const restoreLogText = readDockerLogs(restoredContainer);
    writeFileSync(restoreLogPath, restoreLogText);

    const restoredUrl = `postgresql://vibress:vibress@127.0.0.1:${restoredPort}/${dbName}`;
    const restoredAdmin = new Client({ connectionString: restoredUrl });
    restoredAdmin.on("error", () => undefined);
    await restoredAdmin.connect();

    // Confirm PITR actually rewound tenantA rows back to 'draft' and erased BACKFILL operation row.
    await restoredAdmin.query("SELECT set_config('vibress.tenant_id', $1, false)", [tenantA]);
    const escapedTarget = `public.${restoredAdmin.escapeIdentifier(manifest.resources[0]!.tableName)}`;
    const rewoundRows = await restoredAdmin.query<{ status: string }>(
      `SELECT status FROM ${escapedTarget} WHERE tenant_id = $1 ORDER BY id ASC`,
      [tenantA],
    );
    expect(rewoundRows.rows.map(r => r.status)).toEqual(["draft", "draft"]);
    const rewoundOps = await restoredAdmin.query("SELECT count(*)::int AS c FROM public.platform_schema_backfill_operations");
    expect(rewoundOps.rows[0]?.c).toBe(0);

    const tools = createPgToolWrappers(binDir, restoredContainer);
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 120_000).toISOString();
    const controllerRecord = signRestoreControllerRecord(
      {
        version: 1,
        controllerId: "d02_pitr_controller",
        restoreId: randomUUID(),
        issuedAt: nowIso,
        expiresAt: expIso,
        installationId,
        applicationId,
        databaseName: dbName,
        databaseOid,
        systemIdentifier,
        backupId: randomUUID(),
        backupManifestSha256: sha256File(path.join(backupTarget, "backup_manifest")),
        backupTimeline: 1,
        restoreTargetName,
        restoreTargetLsn,
        restoreTargetTime,
        restoredTimeline: 2,
        replayedToLsn: restoreTargetLsn,
        restoreLogSha256: sha256File(restoreLogPath),
        planDigest: backfillResult.planDigest,
        manifestDigest: manifest.digest,
        physicalDigest: physical.digest,
        operationId: backfillOpId,
        ledgerId,
        ledgerSequence: backfillResult.ledgerSequence,
        ledgerHead: backfillResult.ledgerHead,
        recoveryEpoch: initialEpoch,
      },
      controllerKeys.privateKey,
    );

    const evidence = await collectTrustedBackfillRestoreEvidence({
      db: restoredAdmin,
      config: {
        trustedRoot: tmpRoot,
        backupDirectory: backupTarget,
        restoredDataDirectory: restoredPgdata,
        walArchiveDirectory: walDir,
        restoreLogFile: restoreLogPath,
        ...tools,
        controllerPublicKey: controllerKeys.publicKey,
      },
      controllerRecord,
      ledger,
    });
    expect(evidence.restore.timeline).toBe(2);
    expect(evidence.originalTransaction.commitObservedInWal).toBe(true);

    const challenge = randomUUID();
    const observation = buildRestoreControllerObservationFromEvidence({
      evidence,
      challenge,
      freshEpoch,
      controllerPrivateKey: controllerKeys.privateKey,
    });
    const proof = await authority.issueProofFromControllerObservation(challenge, observation);
    expect((await authority.recoveryState()).state).toBe("RECOVERY_PENDING");

    const opRestoredUrl = `postgresql://${operatorRole}:${rolePassword}@127.0.0.1:${restoredPort}/${dbName}`;
    const opRestored = new Client({ connectionString: opRestoredUrl });
    opRestored.on("error", () => undefined);
    await opRestored.connect();

    await opRestored.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await opRestored.query("SELECT set_config('vibress.application_id', $1, true), set_config('vibress.tenant_id', $2, true), set_config('vibress.installation_id', $3, true)", [
      applicationId,
      tenantA,
      installationId,
    ]);
    const obsBeforeRepair = await observeTargetState(opRestored, rowIds);
    await opRestored.query("COMMIT");

    const plan = planBackfillRecovery({
      lineage: evidence,
      installationId,
      applicationId,
      databaseName: dbName,
      tenantId: tenantA,
      resourceId: "d02_records",
      column: "status",
      currentManifestDigest: manifest.digest,
      currentPhysicalDigest: physical.digest,
      targetType: "text",
      ownership: "tenant",
      freshEpoch,
      observedRows: {
        rowIds,
        digest: computeBackfillRowsDigest(obsBeforeRepair.rows),
        unchangedDataDigest: obsBeforeRepair.unchangedDataDigest,
      },
      receipt: null,
      liveAuthorization: null,
    });
    expect(plan.disposition).toBe("FORWARD_REPAIR");

    // Negative: expired authorization fails closed.
    await expect(
      executeBackfillRecoveryRepair({
        operatorClient: opRestored,
        authority,
        ledger,
        proof,
        plan,
        identity,
        sourceTransactionId: backfillResult.transactionId,
        sourcePlanDigest: backfillResult.planDigest,
        physicalDigest: physical.digest,
        tableName: targetTable,
        liveAuthorization: {
          active: true,
          principalId: "admin_user",
          tenantId: tenantA,
          installationId,
          planDigest: plan.repairPlanDigest!,
          approvalId: plan.approvalId!,
          epoch: freshEpoch,
          expiresAt: new Date(Date.now() - 10_000).toISOString(),
        },
        observeTargetState: (tx, ids) => observeTargetState(tx as Client, ids),
      }),
    ).rejects.toThrow("M03_BACKFILL_WRITER_REFUSED:STALE_OR_WRONG_AUTHORIZATION");

    const repairResult = await executeBackfillRecoveryRepair({
      operatorClient: opRestored,
      authority,
      ledger,
      proof,
      plan,
      identity,
      sourceTransactionId: backfillResult.transactionId,
      sourcePlanDigest: backfillResult.planDigest,
      physicalDigest: physical.digest,
      tableName: targetTable,
      liveAuthorization: {
        active: true,
        principalId: "admin_user",
        tenantId: tenantA,
        installationId,
        planDigest: plan.repairPlanDigest!,
        approvalId: plan.approvalId!,
        epoch: freshEpoch,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      observeTargetState: (tx, ids) => observeTargetState(tx as Client, ids),
    });

    expect(repairResult.authorityState.state).toBe("ACTIVE");
    expect(repairResult.authorityState.activeEpoch).toBe(freshEpoch);
    expect(repairResult.correctiveTransactionId).not.toBe(backfillResult.transactionId);

    // Verify runtime role sees repaired rows and untouched tenant B row.
    const rtRestored = new Client({ connectionString: `postgresql://${runtimeRole}:${rolePassword}@127.0.0.1:${restoredPort}/${dbName}` });
    rtRestored.on("error", () => undefined);
    await rtRestored.connect();
    await rtRestored.query("SELECT set_config('vibress.tenant_id', $1, false)", [tenantA]);
    const afterA = await rtRestored.query<{ status: string }>(`SELECT status FROM ${escapedTarget} ORDER BY id ASC`);
    expect(afterA.rows.map(r => r.status)).toEqual(["published", "published"]);
    await rtRestored.query("SELECT set_config('vibress.tenant_id', $1, false)", [tenantB]);
    const afterB = await rtRestored.query<{ status: string }>(`SELECT status FROM ${escapedTarget}`);
    expect(afterB.rows.map(r => r.status)).toEqual(["untouched"]);

    // Runtime role remains denied access to backfill operator tables (0071 invariant).
    await expect(rtRestored.query("SELECT count(*) FROM public.platform_schema_backfill_operations")).rejects.toMatchObject({ code: "42501" });

    // Duplicate replay after repair is ALREADY_COMPLETE (before post-repair runtime writes).
    await opRestored.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await opRestored.query("SELECT set_config('vibress.application_id', $1, true), set_config('vibress.tenant_id', $2, true), set_config('vibress.installation_id', $3, true)", [
      applicationId,
      tenantA,
      installationId,
    ]);
    const obsAfter = await observeTargetState(opRestored, rowIds);
    const receiptRes = await opRestored.query<{
      operation_id: string;
      plan_digest: string;
      receipt_digest: string;
      progress_digest: string;
      kind: "BACKFILL" | "RECOVERY_REPAIR";
    }>(
      `SELECT operation_id::text, plan_digest, receipt_digest, progress_digest, kind
         FROM public.platform_schema_backfill_operations
        WHERE installation_id = $1 AND operation_id = $2::uuid`,
      [installationId, repairResult.repairOperationId],
    );
    await opRestored.query("COMMIT");
    const r = receiptRes.rows[0]!;
    const replayPlan = planBackfillRecovery({
      lineage: evidence,
      installationId,
      applicationId,
      databaseName: dbName,
      tenantId: tenantA,
      resourceId: "d02_records",
      column: "status",
      currentManifestDigest: manifest.digest,
      currentPhysicalDigest: physical.digest,
      targetType: "text",
      ownership: "tenant",
      freshEpoch,
      observedRows: {
        rowIds,
        digest: computeBackfillRowsDigest(obsAfter.rows),
        unchangedDataDigest: obsAfter.unchangedDataDigest,
      },
      receipt: {
        operationId: r.operation_id,
        planDigest: r.plan_digest,
        receiptDigest: r.receipt_digest,
        progressDigest: r.progress_digest,
        kind: r.kind,
      },
      liveAuthorization: null,
    });
    expect(replayPlan.disposition).toBe("ALREADY_COMPLETE");

    // Verify runtime role can perform post-repair writes under tenant A scope.
    await rtRestored.query("SELECT set_config('vibress.tenant_id', $1, false)", [tenantA]);
    await rtRestored.query(`UPDATE ${escapedTarget} SET title = 'Post Repair' WHERE id = $1::uuid`, [row1]);

    // Verify pg-wire-proxy drops the ACTUAL write COMMIT ACK (2nd COMMIT, after read-only observation COMMIT)
    // and fails closed with M03_BACKFILL_COMMIT_UNCERTAIN while preserving the ADMITTED ledger entry.
    const prevDbUrl = process.env.DATABASE_URL;
    const prevUpstream = process.env.M03_FAULT_UPSTREAM_PORT;
    process.env.DATABASE_URL = opRestoredUrl;
    process.env.M03_FAULT_UPSTREAM_PORT = String(restoredPort);
    const proxy = await startCommitAckDropProxy(2);
    try {
      const ackDropLedger = new ExternalBackfillLedger(
        s3,
        {
          ledgerId: randomUUID(),
          installationId,
          applicationId,
          databaseName: dbName,
          systemIdentifier,
          epoch: freshEpoch,
        },
        ledgerKeys.privateKey,
        ledgerKeys.publicKey,
        `backfill-ledger/${suffix}-ackdrop`,
      );
      await ackDropLedger.initialize();
      const proxyUrl = new URL(opRestoredUrl);
      proxyUrl.port = String(proxy.port);
      const proxiedOp = new Client({ connectionString: proxyUrl.toString() });
      proxiedOp.on("error", () => undefined);
      await proxiedOp.connect();
      const ackDropOpId = randomUUID();
      await expect(
        executeTransactionalBackfill({
          operatorClient: proxiedOp,
          authority,
          ledger: ackDropLedger,
          operationId: ackDropOpId,
          approvalId: randomUUID(),
          installationId,
          applicationId,
          databaseName: dbName,
          tenantId: tenantA,
          resourceId: "d02_records",
          tableName: targetTable,
          column: "status",
          targetValue: "archived",
          rowIds,
          manifestDigest: manifest.digest,
          physicalDigest: physical.digest,
          expectedEpoch: freshEpoch,
          observeTargetState: (tx, ids) => observeTargetState(tx as Client, ids),
        }),
      ).rejects.toThrow(/M03_BACKFILL_COMMIT_UNCERTAIN/);
      await proxy.serverCommitObserved;
      const snapAfterDrop = await ackDropLedger.snapshot();
      const admittedOp = snapAfterDrop.operations.find(op => op.admission.operationId === ackDropOpId);
      expect(admittedOp).toBeDefined();
      expect(admittedOp?.outcome).toBe("ADMITTED");
      await proxiedOp.end().catch(() => undefined);

      // Executable uncertain-COMMIT reconciliation inspects PG16 receipt + target rows
      // and settles the ADMITTED ledger operation to COMMITTED without re-executing.
      const reconciled = await reconcileUncertainBackfillCommit({
        operatorClient: opRestored,
        authority,
        ledger: ackDropLedger,
        operationId: ackDropOpId,
        installationId,
        applicationId,
        expectedEpoch: freshEpoch,
        observeTargetState: (tx, ids) => observeTargetState(tx as Client, ids),
      });
      expect(reconciled.status).toBe("SETTLED_COMMITTED");
      const snapAfterReconcile = await ackDropLedger.snapshot();
      expect(snapAfterReconcile.operations.find(op => op.admission.operationId === ackDropOpId)?.outcome).toBe("COMMITTED");
    } finally {
      await proxy.close();
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevDbUrl;
      if (prevUpstream === undefined) delete process.env.M03_FAULT_UPSTREAM_PORT; else process.env.M03_FAULT_UPSTREAM_PORT = prevUpstream;
    }

    await rtRestored.end();
    await opRestored.end();
    await restoredAdmin.end();
  });
});
