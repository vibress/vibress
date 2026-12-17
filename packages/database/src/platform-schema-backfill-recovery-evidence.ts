import { createHash, verify, type KeyObject } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ClientBase } from "pg";
import { asApplicationId, asInstallationId } from "@vibress/platform-kernel";
import { compileProvisioningContract, parseSchemaManifest } from "@vibress/schema-engine";
import type { ExternalBackfillLedger, ExternalBackfillLedgerSnapshot } from "@vibress/security";

const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LSN = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_LOG_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_OUTPUT = 32 * 1024 * 1024;
const MAX_RESTORE_POINT_RECORD_BYTES = 256n;

export interface RestoreControllerRecord {
  readonly version: 1;
  readonly controllerId: string;
  readonly restoreId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly databaseOid: string;
  readonly systemIdentifier: string;
  readonly backupId: string;
  readonly backupManifestSha256: string;
  readonly backupTimeline: number;
  readonly restoreTargetName: string;
  readonly restoreTargetLsn: string;
  readonly restoreTargetTime: string;
  readonly restoredTimeline: number;
  readonly replayedToLsn: string;
  readonly restoreLogSha256: string;
  readonly planDigest: string;
  readonly manifestDigest: string;
  readonly physicalDigest: string;
  readonly operationId: string;
  readonly ledgerId: string;
  readonly ledgerSequence: number;
  readonly ledgerHead: string;
  readonly recoveryEpoch: string;
  readonly signature: string;
}

export interface TrustedRestoreCollectorConfig {
  /** All paths and executables come from root-owned controller configuration. */
  readonly trustedRoot: string;
  readonly backupDirectory: string;
  readonly restoredDataDirectory: string;
  readonly walArchiveDirectory: string;
  readonly restoreLogFile: string;
  readonly pgVerifybackupPath: string;
  readonly pgControldataPath: string;
  readonly pgWaldumpPath: string;
  readonly controllerPublicKey: KeyObject;
}

export interface VerifiedBackfillRestoreEvidence {
  readonly version: 1;
  readonly scope: "LINEAGE_ONLY_NO_REPAIR_AUTHORITY";
  readonly controllerId: string;
  readonly restoreId: string;
  readonly identity: {
    readonly installationId: string;
    readonly applicationId: string;
    readonly databaseName: string;
    readonly databaseOid: string;
    readonly systemIdentifier: string;
    readonly postgresMajor: 16;
  };
  readonly backup: { readonly backupId: string; readonly manifestSha256: string; readonly sourceTimeline: number; readonly checkpointLsn: string };
  readonly restore: {
    readonly targetName: string;
    readonly targetLsn: string;
    readonly targetTime: string;
    readonly timeline: number;
    readonly replayedToLsn: string;
    readonly ancestry: readonly { readonly timeline: number; readonly parentTimeline: number; readonly forkLsn: string; readonly historyDigest: string }[];
  };
  readonly database: { readonly inRecovery: false; readonly checkpointTimeline: number; readonly currentLsn: string | null };
  readonly manifest: { readonly digest: string; readonly provisioningContractDigest: string };
  readonly ledger: ExternalBackfillLedgerSnapshot;
  readonly operation: ExternalBackfillLedgerSnapshot["operations"][number];
  readonly originalTransaction: { readonly transactionId: string; readonly commitLsn: string; readonly commitObservedInWal: true };
  readonly evidenceDigest: string;
}

function fail(reason: string): never { throw new Error(`M03_RESTORE_EVIDENCE_REFUSED:${reason}`); }
function hash(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${stable(object[key])}`).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) return fail("NON_CANONICAL_RECORD");
  return encoded;
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
export function restoreControllerRecordMessage(record: Omit<RestoreControllerRecord, "signature">): Buffer {
  return Buffer.from(stable(["VIBRESS-M03-RESTORE-CONTROLLER-RECORD-V1", record]));
}
function validRecord(raw: unknown, publicKey: KeyObject): raw is RestoreControllerRecord {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  const fields = ["version", "controllerId", "restoreId", "issuedAt", "expiresAt", "installationId", "applicationId", "databaseName", "databaseOid", "systemIdentifier", "backupId", "backupManifestSha256", "backupTimeline", "restoreTargetName", "restoreTargetLsn", "restoreTargetTime", "restoredTimeline", "replayedToLsn", "restoreLogSha256", "planDigest", "manifestDigest", "physicalDigest", "operationId", "ledgerId", "ledgerSequence", "ledgerHead", "recoveryEpoch", "signature"] as const;
  if (!exact(record, fields) || record.version !== 1 || typeof record.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(record.signature)) return false;
  const { signature, ...unsigned } = record;
  if (!verify(null, restoreControllerRecordMessage(unsigned as unknown as Omit<RestoreControllerRecord, "signature">), publicKey, Buffer.from(signature, "base64url"))) return false;
  const now = Date.now();
  return typeof record.controllerId === "string" && /^[a-z][a-z0-9_-]{1,62}$/.test(record.controllerId) && UUID.test(String(record.restoreId)) &&
    typeof record.issuedAt === "string" && Number.isFinite(Date.parse(record.issuedAt)) && Date.parse(record.issuedAt) <= now + 5_000 &&
    typeof record.expiresAt === "string" && Number.isFinite(Date.parse(record.expiresAt)) && Date.parse(record.expiresAt) > now && Date.parse(record.expiresAt) - Date.parse(record.issuedAt) <= 10 * 60_000 &&
    /^[a-z][a-z0-9_-]{1,62}$/.test(String(record.installationId)) && /^[a-z][a-z0-9_-]{1,62}$/.test(String(record.applicationId)) &&
    typeof record.databaseName === "string" && /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(record.databaseName) && /^\d{1,10}$/.test(String(record.databaseOid)) && /^\d{1,20}$/.test(String(record.systemIdentifier)) &&
    UUID.test(String(record.backupId)) && SHA256.test(String(record.backupManifestSha256)) && Number.isSafeInteger(record.backupTimeline) && Number(record.backupTimeline) > 0 &&
    typeof record.restoreTargetName === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(record.restoreTargetName) && LSN.test(String(record.restoreTargetLsn)) &&
    typeof record.restoreTargetTime === "string" && Number.isFinite(Date.parse(record.restoreTargetTime)) && Number.isSafeInteger(record.restoredTimeline) && Number(record.restoredTimeline) > 0 &&
    LSN.test(String(record.replayedToLsn)) && SHA256.test(String(record.restoreLogSha256)) && SHA256.test(String(record.planDigest)) && SHA256.test(String(record.manifestDigest)) && SHA256.test(String(record.physicalDigest)) &&
    UUID.test(String(record.operationId)) && UUID.test(String(record.ledgerId)) && Number.isSafeInteger(record.ledgerSequence) && Number(record.ledgerSequence) >= 1 &&
    SHA256.test(String(record.ledgerHead)) && UUID.test(String(record.recoveryEpoch));
}
export function verifyRestoreControllerRecord(raw: unknown, publicKey: KeyObject): RestoreControllerRecord {
  if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" || !validRecord(raw, publicKey)) return fail("CONTROLLER_RECORD");
  return Object.freeze(raw);
}

function resolveInside(root: string, path: string, kind: "file" | "directory"): string {
  if (!isAbsolute(path)) return fail("NON_ABSOLUTE_TRUSTED_PATH");
  const real = realpathSync(path);
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) return fail("PATH_OUTSIDE_TRUSTED_ROOT");
  const stat = lstatSync(real);
  if (stat.isSymbolicLink() || (kind === "directory" ? !stat.isDirectory() : !stat.isFile())) return fail("PATH_TYPE");
  return real;
}
function runTool(binary: string, args: readonly string[], maxBuffer = MAX_TOOL_OUTPUT): string {
  if (!isAbsolute(binary)) return fail("TOOL_PATH");
  const executable = realpathSync(binary);
  try {
    return execFileSync(executable, [...args], { encoding: "utf8", timeout: 60_000, maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return fail("TRUSTED_POSTGRES_TOOL_FAILED");
  }
}
function runWaldumpTransactionScan(
  binary: string,
  walArchiveDirectory: string,
  startLsn: string,
  timeline: number,
  transactionId: string,
): string {
  if (!isAbsolute(binary)) return fail("TOOL_PATH");
  const executable = realpathSync(binary);
  const args = ["-p", walArchiveDirectory, "-s", startLsn, "-t", String(timeline), "-x", transactionId];
  try {
    return execFileSync(executable, args, { encoding: "utf8", timeout: 60_000, maxBuffer: MAX_TOOL_OUTPUT, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const toolError = error as { stdout?: unknown; stderr?: unknown };
    const stdout = typeof toolError.stdout === "string" ? toolError.stdout : "";
    const stderr = typeof toolError.stderr === "string" ? toolError.stderr : "";
    // pg_waldump -p <archive> -s <lsn> -x <txid> exits non-zero when it reaches the unarchived next segment after scanning archived WAL.
    if (stderr.includes("could not find file") && stdout.includes("desc: COMMIT")) {
      return stdout;
    }
    return fail("TRUSTED_POSTGRES_TOOL_FAILED");
  }
}
function formatLsn(num: bigint): string {
  return `${(num >> 32n).toString(16).toUpperCase()}/${(num & 0xffff_ffffn).toString(16).toUpperCase()}`;
}
function canonicalLsn(value: string): string {
  return formatLsn(lsnNumber(value));
}
export function assertRestoreTargetForkBinding(input: {
  readonly targetMarkerLsn: string;
  readonly restoreTargetLsn: string;
  readonly forkLsn?: string;
}): void {
  const marker = lsnNumber(input.targetMarkerLsn);
  const targetDelta = lsnNumber(input.restoreTargetLsn) - marker;
  const forkDelta = input.forkLsn === undefined ? null : lsnNumber(input.forkLsn) - marker;
  if (targetDelta < 0n || targetDelta > MAX_RESTORE_POINT_RECORD_BYTES ||
      forkDelta !== null && (forkDelta < 0n || forkDelta > MAX_RESTORE_POINT_RECORD_BYTES)) {
    return fail("RESTORE_TARGET_LSN_MISMATCH");
  }
}
function controlValue(output: string, label: string): string {
  const line = output.split(/\r?\n/).find(value => value.startsWith(`${label}:`));
  if (!line) return fail("PG_CONTROLDATA_FIELD");
  return line.slice(label.length + 1).trim();
}
function lsnNumber(value: string): bigint {
  if (!LSN.test(value)) return fail("INVALID_LSN");
  const [high, low] = value.split("/");
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`);
}
function parseBackupLabel(label: string): { checkpointLsn: string; sourceTimeline: number } {
  const checkpoint = /^CHECKPOINT LOCATION:\s*([0-9A-F]{1,8}\/[0-9A-F]{1,8})/m.exec(label)?.[1];
  const timeline = /^START TIMELINE:\s*(\d+)/m.exec(label)?.[1];
  if (!checkpoint || !timeline) return fail("BACKUP_LABEL");
  return { checkpointLsn: checkpoint, sourceTimeline: Number(timeline) };
}
function parseTimelineHistory(text: string, targetTimeline: number): Array<{ parentTimeline: number; forkLsn: string }> {
  const rows = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  if (rows.length === 0 || rows.length > 32) return fail("TIMELINE_HISTORY_BOUND");
  const ancestry = rows.map(line => {
    const match = /^(\d+)\s+([0-9A-F]{1,8}\/[0-9A-F]{1,8})\s+.+$/.exec(line);
    if (!match) return fail("TIMELINE_HISTORY_FORMAT");
    return { parentTimeline: Number(match[1]), forkLsn: match[2]! };
  });
  let expectedParent = ancestry[0]!.parentTimeline;
  for (let index = 0; index < ancestry.length; index += 1) {
    const item = ancestry[index]!;
    if (item.parentTimeline !== expectedParent || !Number.isSafeInteger(item.parentTimeline) || item.parentTimeline < 1) return fail("TIMELINE_HISTORY_CHAIN");
    const child = index + 1 < ancestry.length ? ancestry[index + 1]!.parentTimeline : targetTimeline;
    if (child <= item.parentTimeline) return fail("TIMELINE_HISTORY_ORDER");
    expectedParent = child;
  }
  if (expectedParent !== targetTimeline) return fail("TIMELINE_HISTORY_TARGET");
  return ancestry;
}

/**
 * Independently inspects an actual PG16 restored cluster, its verified base
 * backup, WAL archive, timeline ancestry, signed orchestration log, and the
 * separately stored BACKFILL ledger. No caller-supplied row or timeline claim
 * is accepted without a pinned restore-controller signature and comparison to
 * the physical PostgreSQL/WAL artifacts. This collector does not inspect
 * affected rows, durable receipts/progress, live IAM, or actual target-column
 * catalog state. Its result is lineage evidence only and is not repair authority.
 */
export async function collectTrustedBackfillRestoreEvidence(input: {
  readonly db: ClientBase;
  readonly config: TrustedRestoreCollectorConfig;
  readonly controllerRecord: unknown;
  readonly ledger: ExternalBackfillLedger;
}): Promise<VerifiedBackfillRestoreEvidence> {
  const { db, config } = input;
  if (config.controllerPublicKey.type !== "public" || config.controllerPublicKey.asymmetricKeyType !== "ed25519") return fail("CONTROLLER_KEY");
  const record = verifyRestoreControllerRecord(input.controllerRecord, config.controllerPublicKey);
  const root = realpathSync(config.trustedRoot);
  const backupDirectory = resolveInside(root, config.backupDirectory, "directory");
  const restoredDataDirectory = resolveInside(root, config.restoredDataDirectory, "directory");
  const walArchiveDirectory = resolveInside(root, config.walArchiveDirectory, "directory");
  const restoreLogFile = resolveInside(root, config.restoreLogFile, "file");
  if (new Set([backupDirectory, restoredDataDirectory, walArchiveDirectory]).size !== 3) return fail("RESTORE_PATH_ALIAS");
  if (statSync(restoreLogFile).size > MAX_LOG_BYTES) return fail("RESTORE_LOG_BOUND");
  const restoreLog = readFileSync(restoreLogFile);
  if (hash(restoreLog) !== record.restoreLogSha256) return fail("RESTORE_LOG_DIGEST");
  const logText = restoreLog.toString("utf8");
  if (!logText.includes(`recovery stopping at restore point "${record.restoreTargetName}"`) ||
    !logText.includes("archive recovery complete") || !logText.includes(`selected new timeline ID: ${record.restoredTimeline}`)) return fail("RESTORE_TARGET_NOT_OBSERVED");

  const verifybackupVersion = runTool(config.pgVerifybackupPath, ["--version"]);
  if (!verifybackupVersion.includes("PostgreSQL") || !/\b16\.\d+\b/.test(verifybackupVersion)) return fail("PG_VERIFYBACKUP_VERSION");
  runTool(config.pgVerifybackupPath, ["--wal-directory", walArchiveDirectory, backupDirectory]);
  const manifestPath = resolve(backupDirectory, "backup_manifest");
  const manifestStat = lstatSync(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size < 1 || manifestStat.size > MAX_MANIFEST_BYTES) return fail("BACKUP_MANIFEST_BOUND");
  const manifestBytes = readFileSync(manifestPath);
  const manifestHash = hash(manifestBytes);
  if (manifestHash !== record.backupManifestSha256) return fail("BACKUP_MANIFEST_DIGEST");
  let backupManifest: unknown;
  try { backupManifest = JSON.parse(manifestBytes.toString("utf8")); } catch { return fail("BACKUP_MANIFEST_JSON"); }
  if (backupManifest === null || typeof backupManifest !== "object" || Array.isArray(backupManifest)) return fail("BACKUP_MANIFEST_SCHEMA");
  const manifestSystemIdentifier = /"System-Identifier"\s*:\s*(\d+)/.exec(manifestBytes.toString("utf8"))?.[1];
  if (manifestSystemIdentifier !== undefined && manifestSystemIdentifier !== record.systemIdentifier) return fail("BACKUP_SYSTEM_IDENTIFIER");
  const backupControl = runTool(config.pgControldataPath, [backupDirectory]);
  const restoredControl = runTool(config.pgControldataPath, [restoredDataDirectory]);
  if (controlValue(backupControl, "Database system identifier") !== record.systemIdentifier ||
    controlValue(restoredControl, "Database system identifier") !== record.systemIdentifier) return fail("PG_SYSTEM_IDENTIFIER");
  const sourceCheckpointTimeline = Number(controlValue(backupControl, "Latest checkpoint's TimeLineID"));
  const restoredTimeline = Number(controlValue(restoredControl, "Latest checkpoint's TimeLineID"));
  if (sourceCheckpointTimeline !== record.backupTimeline || restoredTimeline !== record.restoredTimeline) return fail("PG_TIMELINE_IDENTITY");
  const label = readFileSync(resolve(backupDirectory, "backup_label"), "utf8");
  const backup = parseBackupLabel(label);
  if (backup.sourceTimeline !== record.backupTimeline) return fail("BACKUP_LABEL_TIMELINE");

  let ancestry: VerifiedBackfillRestoreEvidence["restore"]["ancestry"] = [];
  if (record.restoredTimeline > record.backupTimeline) {
    const targetHistoryPath = resolve(walArchiveDirectory, `${String(record.restoredTimeline).padStart(8, "0")}.history`);
    const targetHistory = readFileSync(targetHistoryPath);
    const parsed = parseTimelineHistory(targetHistory.toString("utf8"), record.restoredTimeline);
    ancestry = parsed.map((item, index) => {
      const childTimeline = index + 1 < parsed.length ? parsed[index + 1]!.parentTimeline : record.restoredTimeline;
      const childHistoryPath = resolve(walArchiveDirectory, `${String(childTimeline).padStart(8, "0")}.history`);
      const childHistory = readFileSync(childHistoryPath);
      return { timeline: childTimeline, parentTimeline: item.parentTimeline, forkLsn: item.forkLsn, historyDigest: hash(childHistory) };
    });
    if (ancestry[0]?.parentTimeline !== record.backupTimeline || ancestry.at(-1)?.timeline !== record.restoredTimeline) return fail("TIMELINE_ANCESTRY_BINDING");
  } else if (record.restoredTimeline !== record.backupTimeline) return fail("TIMELINE_ANCESTRY_ORDER");

  const ledger = await input.ledger.snapshot();
  const restoreLedgerAnchor = ledger.history.find(item => item.sequence === record.ledgerSequence);
  const ledgerTail = ledger.history.filter(item => item.sequence > record.ledgerSequence);
  if (ledger.revoked || ledger.scope.ledgerId !== record.ledgerId || ledger.scope.installationId !== record.installationId ||
    ledger.scope.applicationId !== record.applicationId || ledger.scope.databaseName !== record.databaseName ||
    ledger.scope.systemIdentifier !== record.systemIdentifier || ledger.scope.epoch !== record.recoveryEpoch ||
    !restoreLedgerAnchor || restoreLedgerAnchor.head !== record.ledgerHead || ledgerTail.length > 2 ||
    ledgerTail.some(item => item.operationId !== record.operationId ||
      !["BACKFILL_REPAIR_ADMITTED", "BACKFILL_REPAIR_COMMITTED"].includes(item.type))) return fail("EXTERNAL_LEDGER_HEAD");
  const operation = ledger.operations.find(item => item.admission.operationId === record.operationId);
  if (!operation || operation.admission.previousEpoch !== record.recoveryEpoch || operation.admission.planDigest !== record.planDigest ||
    operation.admission.manifestDigest !== record.manifestDigest || operation.admission.physicalDigest !== record.physicalDigest) return fail("EXTERNAL_LEDGER_OPERATION");

  const status = db as ClientBase & { getTransactionStatus?: () => string | null };
  if (typeof status.getTransactionStatus !== "function" || (status.getTransactionStatus() !== "I" && status.getTransactionStatus() !== null)) return fail("DEDICATED_IDLE_CONNECTION_REQUIRED");
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await db.query("SET LOCAL search_path=pg_catalog; SET LOCAL statement_timeout='20s'");
    const identity = (await db.query<{ databaseName: string; databaseOid: string; systemIdentifier: string; timeline: number; inRecovery: boolean; serverVersion: number; currentLsn: string | null }>(
      "SELECT current_database() AS \"databaseName\",d.oid::text AS \"databaseOid\",(pg_catalog.pg_control_system()).system_identifier::text AS \"systemIdentifier\",(pg_catalog.pg_control_checkpoint()).timeline_id AS timeline,pg_catalog.pg_is_in_recovery() AS \"inRecovery\",current_setting('server_version_num')::int AS \"serverVersion\",pg_catalog.pg_last_wal_replay_lsn()::text AS \"currentLsn\" FROM pg_catalog.pg_database d WHERE d.datname=current_database()",
    )).rows[0];
    if (!identity || identity.databaseName !== record.databaseName || identity.databaseOid !== record.databaseOid || identity.systemIdentifier !== record.systemIdentifier ||
      identity.timeline !== record.restoredTimeline || identity.inRecovery || identity.serverVersion < 160000 || identity.serverVersion >= 170000) return fail("RESTORED_DATABASE_IDENTITY");
    const registry = (await db.query<{ application_id: string; manifest: string; manifest_digest: string }>(
      "SELECT application_id,manifest,manifest_digest FROM public.platform_schema_registry WHERE installation_id=$1",
      [record.installationId],
    )).rows;
    if (registry.length !== 1 || registry[0]?.application_id !== record.applicationId || registry[0]?.manifest_digest !== operation.admission.manifestDigest) return fail("RESTORED_MANIFEST_IDENTITY");
    const manifest = parseSchemaManifest(JSON.parse(registry[0]!.manifest));
    if (manifest.digest !== operation.admission.manifestDigest || JSON.stringify(manifest) !== registry[0]!.manifest ||
      manifest.installationId !== asInstallationId(record.installationId) || manifest.applicationId !== asApplicationId(record.applicationId)) return fail("RESTORED_MANIFEST_DIGEST");
    const physical = compileProvisioningContract(manifest, { installationId: asInstallationId(record.installationId), applicationId: asApplicationId(record.applicationId) });
    const marker = runTool(config.pgWaldumpPath, ["-p", walArchiveDirectory, "-s", backup.checkpointLsn, "-e", formatLsn(lsnNumber(record.restoreTargetLsn) + 1n), "-t", String(record.backupTimeline)]);
    const targetMarker = marker.split(/\r?\n/).find(line => (line.includes("RESTORE_POINT") || line.includes("RESTORE POINT")) && line.includes(record.restoreTargetName));
    if (!targetMarker) return fail("RESTORE_TARGET_WAL_MISSING");
    const targetMarkerLsn = /\blsn:\s*([0-9A-F]{1,8}\/[0-9A-F]{1,8})\b/.exec(targetMarker)?.[1];
    if (!targetMarkerLsn) return fail("RESTORE_TARGET_LSN_MISMATCH");
    assertRestoreTargetForkBinding({
      targetMarkerLsn,
      restoreTargetLsn: record.restoreTargetLsn,
      ...(ancestry.at(-1) ? { forkLsn: ancestry.at(-1)!.forkLsn } : {}),
    });
    const transactionWal = runWaldumpTransactionScan(config.pgWaldumpPath, walArchiveDirectory, backup.checkpointLsn, record.backupTimeline, operation.admission.transactionId);
    const commitLine = transactionWal.split(/\r?\n/).find(
      line => line.includes("desc: COMMIT") && /\btx:\s+(\d+)\b/.exec(line)?.[1] === operation.admission.transactionId,
    );
    const rawCommitLsn = commitLine ? /\blsn:\s*([0-9A-F]{1,8}\/[0-9A-F]{1,8})\b/.exec(commitLine)?.[1] : undefined;
    if (!rawCommitLsn || lsnNumber(rawCommitLsn) <= lsnNumber(record.restoreTargetLsn) || lsnNumber(record.replayedToLsn) < lsnNumber(record.restoreTargetLsn)) return fail("ORIGINAL_COMMIT_WAL_NOT_PROVEN");
    let commitLsn: string;
    if (operation.outcome === "COMMITTED" && operation.commit?.commitLsn) {
      const ledgerCommitNum = lsnNumber(operation.commit.commitLsn);
      const walCommitNum = lsnNumber(rawCommitLsn);
      if (ledgerCommitNum < walCommitNum || ledgerCommitNum - walCommitNum > 65_536n) {
        return fail("LEDGER_WAL_COMMIT_DIVERGENCE");
      }
      commitLsn = operation.commit.commitLsn;
    } else {
      commitLsn = canonicalLsn(rawCommitLsn);
    }
    await db.query("COMMIT");
    const unsigned = { ...record } as Record<string, unknown>;
    delete unsigned.signature;
    const evidenceDigest = hash(stable([unsigned, ledger.head, operation.admission, commitLsn, manifest.digest, physical.digest, ancestry]));
    return Object.freeze({ version: 1, scope: "LINEAGE_ONLY_NO_REPAIR_AUTHORITY" as const, controllerId: record.controllerId, restoreId: record.restoreId,
      identity: { installationId: record.installationId, applicationId: record.applicationId, databaseName: record.databaseName, databaseOid: record.databaseOid, systemIdentifier: record.systemIdentifier, postgresMajor: 16 as const },
      backup: { backupId: record.backupId, manifestSha256: manifestHash, sourceTimeline: record.backupTimeline, checkpointLsn: backup.checkpointLsn },
      restore: { targetName: record.restoreTargetName, targetLsn: record.restoreTargetLsn, targetTime: record.restoreTargetTime, timeline: record.restoredTimeline, replayedToLsn: record.replayedToLsn, ancestry },
      database: { inRecovery: false as const, checkpointTimeline: identity.timeline, currentLsn: identity.currentLsn },
      manifest: { digest: manifest.digest, provisioningContractDigest: physical.digest }, ledger, operation,
      originalTransaction: { transactionId: operation.admission.transactionId, commitLsn, commitObservedInWal: true as const }, evidenceDigest });
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
