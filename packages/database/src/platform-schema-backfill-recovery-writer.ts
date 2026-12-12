import { createHash, sign, type KeyObject } from "node:crypto";
import type { ClientBase } from "pg";
import {
  externalBackfillRepairAdmissionDigest,
  signRestoreControllerObservation,
  type ExternalBackfillAdmission,
  type ExternalBackfillLedger,
  type ExternalBackfillRepairAdmission,
  type ObjectStoreRecoveryAuthority,
  type RecoveryAuthorityState,
  type RecoveryDatabaseIdentity,
  type RestoreControllerObservation,
  type SignedRecoveryProof,
} from "@vibress/security";
import {
  restoreControllerRecordMessage,
  type RestoreControllerRecord,
  type VerifiedBackfillRestoreEvidence,
} from "./platform-schema-backfill-recovery-evidence";
import type { BackfillRecoveryPlan } from "./platform-schema-backfill-recovery-planner";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const IDENT = /^[a-z][a-z0-9_]{0,62}$/;
const TENANT_ID = /^[a-z][a-z0-9_-]{1,62}$/;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${stable(obj[k])}`).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("M03_BACKFILL_WRITER_UNSERIALIZABLE");
  return encoded;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fail(code: string): never {
  throw new Error(`M03_BACKFILL_WRITER_REFUSED:${code}`);
}

function assertSortedUniqueUuids(rowIds: readonly string[]): readonly string[] {
  if (rowIds.length < 1 || rowIds.length > 100) return fail("ROW_ID_BOUNDS");
  for (let i = 0; i < rowIds.length; i++) {
    const id = rowIds[i]!;
    if (!UUID.test(id)) return fail("INVALID_ROW_UUID");
    if (i > 0 && rowIds[i - 1]! >= id) return fail("ROW_IDS_NOT_STRICTLY_SORTED");
  }
  return rowIds;
}

function assertOperatorIdentity(row: {
  rolsuper: boolean;
  rolbypassrls: boolean;
  session_user: string;
  current_user: string;
  enrolled: boolean;
} | undefined): void {
  if (!row || row.rolsuper || row.rolbypassrls || row.session_user !== row.current_user || !row.enrolled) {
    fail("OPERATOR_PRIVILEGE_OR_ENROLLMENT_INVALID");
  }
}

async function verifyEnrolledOperator(client: ClientBase, installationId: string): Promise<void> {
  const result = await client.query<{
    rolsuper: boolean;
    rolbypassrls: boolean;
    session_user: string;
    current_user: string;
    enrolled: boolean;
  }>(
    `SELECT r.rolsuper, r.rolbypassrls, session_user::text, current_user::text,
            EXISTS (
              SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
               WHERE e.installation_id = $1 AND e.operator_role = session_user::text
            ) AS enrolled
       FROM pg_catalog.pg_roles r
      WHERE r.rolname = session_user`,
    [installationId],
  );
  assertOperatorIdentity(result.rows[0]);
}

function assertQualifiedTableName(tableName: string): { schema: string; table: string } {
  const parts = tableName.split(".");
  if (parts.length === 1 && IDENT.test(parts[0]!)) {
    return { schema: "public", table: parts[0]! };
  }
  if (parts.length === 2 && IDENT.test(parts[0]!) && IDENT.test(parts[1]!)) {
    return { schema: parts[0]!, table: parts[1]! };
  }
  return fail("INVALID_TARGET_TABLE");
}

function quoteTable(client: ClientBase, tableName: string): string {
  const { schema, table } = assertQualifiedTableName(tableName);
  return `${client.escapeIdentifier(schema)}.${client.escapeIdentifier(table)}`;
}

/** Computes the canonical BACKFILL row-state digest matching ExternalBackfillLedger. */
export function computeBackfillRowsDigest(rows: ReadonlyArray<{ readonly id: string; readonly value: unknown }>): string {
  return sha256(JSON.stringify(rows.map(row => ({ id: row.id, value: JSON.stringify(row.value) }))));
}

/** Computes a deterministic BACKFILL plan digest over the operation's immutable target contract. */
export function computeBackfillPlanDigest(input: {
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly column: string;
  readonly targetValue: string;
  readonly rowIds: readonly string[];
  readonly beforeRowsDigest: string;
  readonly expectedRowsDigest: string;
  readonly unchangedDataDigest: string;
  readonly manifestDigest: string;
  readonly physicalDigest: string;
  readonly previousEpoch: string;
}): string {
  return sha256(stable(["VIBRESS-M03-BACKFILL-PLAN-V1", input]));
}

/** Computes a deterministic BACKFILL receipt digest for an operation. */
export function computeBackfillOperationReceiptDigest(input: {
  readonly operationId: string;
  readonly planDigest: string;
  readonly epoch: string;
  readonly expectedRowsDigest: string;
}): string {
  return sha256(stable(["VIBRESS-M03-BACKFILL-RECEIPT-V1", input]));
}

/** Computes a deterministic BACKFILL progress digest for an operation. */
export function computeBackfillProgressDigest(input: {
  readonly operationId: string;
  readonly planDigest: string;
  readonly rowCount: number;
}): string {
  return sha256(stable(["VIBRESS-M03-BACKFILL-PROGRESS-V1", input]));
}

/** Computes the canonical database journal digest used for authority epoch activation. */
export function computeBackfillDatabaseJournalDigest(input: {
  readonly installationId: string;
  readonly operationId: string;
  readonly sourceOperationId: string | null;
  readonly kind: "BACKFILL" | "RECOVERY_REPAIR";
  readonly transactionId: string;
  readonly commitLsn: string;
  readonly rowsDigest: string;
  readonly receiptDigest: string;
  readonly progressDigest: string;
  readonly previousEpoch: string;
  readonly freshEpoch: string | null;
}): string {
  return sha256(stable(["VIBRESS-M03-BACKFILL-DB-JOURNAL-V1", input]));
}

/** Signs an unsigned RestoreControllerRecord with the controller's Ed25519 private key. */
export function signRestoreControllerRecord(
  unsigned: Omit<RestoreControllerRecord, "signature">,
  controllerPrivateKey: KeyObject,
): RestoreControllerRecord {
  const signature = sign(null, restoreControllerRecordMessage(unsigned), controllerPrivateKey).toString("base64url");
  return Object.freeze({ ...unsigned, signature });
}

/** Converts verified PG16 restore lineage into a signed RestoreControllerObservation for ObjectStoreRecoveryAuthority. */
export function buildRestoreControllerObservationFromEvidence(input: {
  readonly evidence: VerifiedBackfillRestoreEvidence;
  readonly challenge: string;
  readonly freshEpoch: string;
  readonly controllerPrivateKey: KeyObject;
  readonly issuedAt?: number;
  readonly ttlMs?: number;
}): RestoreControllerObservation {
  const { evidence, challenge, freshEpoch, controllerPrivateKey } = input;
  if (evidence.scope !== "LINEAGE_ONLY_NO_REPAIR_AUTHORITY") return fail("LINEAGE_SCOPE_INVALID");
  if (!UUID.test(challenge) || !UUID.test(freshEpoch)) return fail("CHALLENGE_OR_EPOCH_INVALID");
  const ttlMs = input.ttlMs ?? 30_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 60_000) return fail("OBSERVATION_TTL_INVALID");
  const issuedAt = input.issuedAt ?? Date.now();
  const expiresAt = issuedAt + ttlMs;
  const admission = evidence.operation.admission;
  if (freshEpoch === admission.previousEpoch) return fail("FRESH_EPOCH_MUST_DIFFER");

  const ancestryDigest = sha256(stable(evidence.restore.ancestry));
  const unsigned: Omit<RestoreControllerObservation, "signature"> = {
    version: 1,
    controllerId: evidence.controllerId,
    challenge,
    issuedAt,
    expiresAt,
    claims: {
      identity: evidence.identity,
      backup: {
        backupId: evidence.backup.backupId,
        sha256: evidence.backup.manifestSha256,
        sourceSystemIdentifier: evidence.identity.systemIdentifier,
        sourceTimeline: evidence.backup.sourceTimeline,
        checkpointLsn: evidence.backup.checkpointLsn,
      },
      restore: {
        targetName: evidence.restore.targetName,
        targetLsn: evidence.restore.targetLsn,
        targetTime: evidence.restore.targetTime,
        restoredTimeline: evidence.restore.timeline,
        replayedToLsn: evidence.restore.replayedToLsn,
        ancestry: evidence.restore.ancestry,
        ancestryDigest,
      },
      ledger: {
        ledgerId: evidence.ledger.scope.ledgerId,
        sequence: evidence.ledger.sequence,
        head: evidence.ledger.head,
      },
      operation: {
        operationId: admission.operationId,
        manifestDigest: admission.manifestDigest,
        planDigest: admission.planDigest,
        tenantId: admission.tenantId,
        resourceId: admission.resourceId,
        column: admission.column,
        expectedRowsDigest: admission.expectedRowsDigest,
        receiptDigest: admission.expectedReceiptDigest,
        progressDigest: admission.expectedProgressDigest,
        previousEpoch: admission.previousEpoch,
        freshEpoch,
      },
    },
    backupVerification: {
      verifier: "pg_verifybackup",
      succeeded: true,
      manifestSha256: evidence.backup.manifestSha256,
    },
    restoreVerification: {
      databaseName: evidence.identity.databaseName,
      databaseOid: evidence.identity.databaseOid,
      systemIdentifier: evidence.identity.systemIdentifier,
      timeline: evidence.restore.timeline,
      isInRecovery: evidence.database.inRecovery,
      replayedToLsn: evidence.restore.replayedToLsn,
      targetName: evidence.restore.targetName,
      targetLsn: evidence.restore.targetLsn,
    },
    ledgerVerification: {
      ledgerId: evidence.ledger.scope.ledgerId,
      sequence: evidence.ledger.sequence,
      head: evidence.ledger.head,
      operationId: admission.operationId,
      planDigest: admission.planDigest,
      expectedRowsDigest: admission.expectedRowsDigest,
      receiptDigest: admission.expectedReceiptDigest,
      progressDigest: admission.expectedProgressDigest,
    },
  };
  return signRestoreControllerObservation(unsigned, controllerPrivateKey);
}

export interface TargetRowObservation {
  readonly rows: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
  readonly unchangedDataDigest: string;
}

export interface TransactionalBackfillInput {
  readonly operatorClient: ClientBase;
  readonly authority: ObjectStoreRecoveryAuthority;
  readonly ledger: ExternalBackfillLedger;
  readonly operationId: string;
  readonly approvalId: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly databaseName: string;
  readonly tenantId: string;
  readonly resourceId: string;
  readonly tableName: string;
  readonly column: string;
  readonly targetValue: string;
  readonly rowIds: readonly string[];
  readonly manifestDigest: string;
  readonly physicalDigest: string;
  readonly expectedEpoch: string;
  readonly observeTargetState: (tx: ClientBase, rowIds: readonly string[]) => Promise<TargetRowObservation>;
}

export interface TransactionalBackfillResult {
  readonly operationId: string;
  readonly transactionId: string;
  readonly commitLsn: string;
  readonly planDigest: string;
  readonly beforeRowsDigest: string;
  readonly expectedRowsDigest: string;
  readonly unchangedDataDigest: string;
  readonly receiptDigest: string;
  readonly progressDigest: string;
  readonly ledgerSequence: number;
  readonly ledgerHead: string;
}

/**
 * Executes a bounded, tenant-scoped BACKFILL under an enrolled non-superuser operator role
 * with pre-COMMIT external ledger admission and post-COMMIT external outcome settlement.
 */
export async function executeTransactionalBackfill(input: TransactionalBackfillInput): Promise<TransactionalBackfillResult> {
  if (!UUID.test(input.operationId) || !UUID.test(input.approvalId) || !UUID.test(input.expectedEpoch)) {
    fail("INVALID_OPERATION_IDENTIFIERS");
  }
  if (!TENANT_ID.test(input.tenantId) || input.tenantId === "pub_default") fail("INVALID_TENANT_ID");
  if (!IDENT.test(input.resourceId) || !IDENT.test(input.column)) fail("INVALID_RESOURCE_OR_COLUMN");
  if (!SHA256.test(input.manifestDigest) || !SHA256.test(input.physicalDigest)) fail("INVALID_MANIFEST_DIGEST");
  if (input.targetValue.length > 4096 || input.targetValue.includes("\u0000")) fail("INVALID_TARGET_VALUE");
  const rowIds = assertSortedUniqueUuids(input.rowIds);

  const authorityState = await input.authority.recoveryState();
  if (authorityState.revoked || authorityState.state !== "ACTIVE" || authorityState.activeEpoch !== input.expectedEpoch) {
    fail("RECOVERY_AUTHORITY_NOT_ACTIVE");
  }

  await verifyEnrolledOperator(input.operatorClient, input.installationId);

  // Observe baseline rows & unchanged data before admitting to the external ledger.
  await input.operatorClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  let initialObservation: TargetRowObservation;
  try {
    await input.operatorClient.query("SELECT set_config('vibress.application_id', $1, true), set_config('vibress.tenant_id', $2, true), set_config('vibress.installation_id', $3, true)", [
      input.applicationId,
      input.tenantId,
      input.installationId,
    ]);
    initialObservation = await input.observeTargetState(input.operatorClient, rowIds);
    await input.operatorClient.query("COMMIT");
  } catch (error) {
    await input.operatorClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  if (initialObservation.rows.length !== rowIds.length || initialObservation.rows.some((r, idx) => r.id !== rowIds[idx])) {
    fail("TARGET_ROW_SET_MISMATCH");
  }
  if (!SHA256.test(initialObservation.unchangedDataDigest)) fail("INVALID_UNCHANGED_DATA_DIGEST");

  const beforeRowsDigest = computeBackfillRowsDigest(initialObservation.rows);
  const expectedRowsDigest = computeBackfillRowsDigest(rowIds.map(id => ({ id, value: input.targetValue })));
  const planDigest = computeBackfillPlanDigest({
    installationId: input.installationId,
    applicationId: input.applicationId,
    databaseName: input.databaseName,
    tenantId: input.tenantId,
    resourceId: input.resourceId,
    column: input.column,
    targetValue: input.targetValue,
    rowIds,
    beforeRowsDigest,
    expectedRowsDigest,
    unchangedDataDigest: initialObservation.unchangedDataDigest,
    manifestDigest: input.manifestDigest,
    physicalDigest: input.physicalDigest,
    previousEpoch: input.expectedEpoch,
  });
  const receiptDigest = computeBackfillOperationReceiptDigest({
    operationId: input.operationId,
    planDigest,
    epoch: input.expectedEpoch,
    expectedRowsDigest,
  });
  const progressDigest = computeBackfillProgressDigest({
    operationId: input.operationId,
    planDigest,
    rowCount: rowIds.length,
  });
  const revisionDigest = sha256(stable(["VIBRESS-M03-BACKFILL-REV-V1", input.operationId, progressDigest]));

  const quotedTable = quoteTable(input.operatorClient, input.tableName);
  const quotedCol = input.operatorClient.escapeIdentifier(input.column);

  await input.operatorClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  let transactionId: string;
  let commitLsn: string;
  let ledgerSequence = 0;
  let ledgerHead = "";

  try {
    await input.operatorClient.query("SELECT set_config('vibress.application_id', $1, true), set_config('vibress.tenant_id', $2, true), set_config('vibress.installation_id', $3, true)", [
      input.applicationId,
      input.tenantId,
      input.installationId,
    ]);

    const epochRes = await input.operatorClient.query<{ epoch_id: string; protocol_state: string }>(
      `SELECT epoch_id::text, protocol_state
         FROM public.platform_schema_backfill_recovery_epochs
        WHERE installation_id = $1
        FOR UPDATE`,
      [input.installationId],
    );
    const epochRow = epochRes.rows[0];
    if (!epochRow || epochRow.protocol_state !== "ACTIVE" || epochRow.epoch_id !== input.expectedEpoch) {
      fail("DB_EPOCH_NOT_ACTIVE");
    }

    const preWriteObs = await input.observeTargetState(input.operatorClient, rowIds);
    if (computeBackfillRowsDigest(preWriteObs.rows) !== beforeRowsDigest || preWriteObs.unchangedDataDigest !== initialObservation.unchangedDataDigest) {
      fail("CONCURRENT_ROW_OR_DATA_DRIFT");
    }

    const txRow = (await input.operatorClient.query<{ txid: string }>("SELECT pg_catalog.txid_current()::text AS txid")).rows[0];
    if (!txRow) fail("TXID_UNAVAILABLE");
    transactionId = txRow.txid;

    const admission: ExternalBackfillAdmission = {
      operationId: input.operationId,
      transactionId,
      approvalId: input.approvalId,
      planDigest,
      manifestDigest: input.manifestDigest,
      physicalDigest: input.physicalDigest,
      tenantId: input.tenantId,
      resourceId: input.resourceId,
      column: input.column,
      targetValue: input.targetValue,
      rowIds: [...rowIds],
      beforeRowsDigest,
      unchangedDataDigest: initialObservation.unchangedDataDigest,
      expectedRowsDigest,
      expectedReceiptDigest: receiptDigest,
      expectedProgressDigest: progressDigest,
      previousEpoch: input.expectedEpoch,
      admittedAt: new Date().toISOString(),
    };
    const admitted = await input.ledger.admit(admission);
    ledgerSequence = admitted.sequence;
    ledgerHead = admitted.head;

    await input.operatorClient.query(
      `UPDATE ${quotedTable} SET ${quotedCol} = $1 WHERE tenant_id = $2 AND id = ANY($3::uuid[])`,
      [input.targetValue, input.tenantId, [...rowIds]],
    );

    const postWriteObs = await input.observeTargetState(input.operatorClient, rowIds);
    if (computeBackfillRowsDigest(postWriteObs.rows) !== expectedRowsDigest || postWriteObs.unchangedDataDigest !== initialObservation.unchangedDataDigest) {
      fail("POST_WRITE_DIGEST_MISMATCH");
    }

    const lsnRow = (await input.operatorClient.query<{ lsn: string }>("SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn")).rows[0];
    if (!lsnRow) fail("COMMIT_LSN_UNAVAILABLE");
    commitLsn = lsnRow.lsn;

    await input.operatorClient.query(
      `INSERT INTO public.platform_schema_backfill_operations (
         installation_id, operation_id, source_operation_id, kind, plan_digest, approval_id,
         manifest_digest, physical_digest, tenant_id, resource_id, column_name, target_value,
         row_ids, before_rows_digest, expected_rows_digest, unchanged_data_digest,
         receipt_digest, progress_digest, recovery_proof_digest, previous_epoch, fresh_epoch,
         transaction_id, external_ledger_id, external_ledger_sequence, external_ledger_head, commit_lsn
       ) VALUES (
         $1, $2::uuid, NULL, 'BACKFILL', $3, $4::uuid,
         $5, $6, $7, $8, $9, $10,
         $11::uuid[], $12, $13, $14,
         $15, $16, NULL, $17::uuid, NULL,
         $18::xid8, $19::uuid, $20, $21, $22::pg_lsn
       )`,
      [
        input.installationId,
        input.operationId,
        planDigest,
        input.approvalId,
        input.manifestDigest,
        input.physicalDigest,
        input.tenantId,
        input.resourceId,
        input.column,
        input.targetValue,
        [...rowIds],
        beforeRowsDigest,
        expectedRowsDigest,
        initialObservation.unchangedDataDigest,
        receiptDigest,
        progressDigest,
        input.expectedEpoch,
        transactionId,
        admitted.scope.ledgerId,
        admitted.sequence,
        admitted.head,
        commitLsn,
      ],
    );

    await input.operatorClient.query(
      `INSERT INTO public.platform_schema_backfill_progress (
         installation_id, source_operation_id, revision_digest, tenant_id, resource_id,
         column_name, target_value, row_ids, chunks, affected_total, complete, last_operation_id
       ) VALUES (
         $1, $2::uuid, $3, $4, $5, $6, $7, $8::uuid[], 0, 0, false, NULL
       )`,
      [
        input.installationId,
        input.operationId,
        revisionDigest,
        input.tenantId,
        input.resourceId,
        input.column,
        input.targetValue,
        [...rowIds],
      ],
    );

    await input.operatorClient.query(
      `UPDATE public.platform_schema_backfill_progress
          SET chunks = 1, affected_total = $3, complete = true, last_operation_id = $2::uuid, updated_at = clock_timestamp()
        WHERE installation_id = $1 AND source_operation_id = $2::uuid`,
      [input.installationId, input.operationId, rowIds.length],
    );

    await input.operatorClient.query("COMMIT");
    const postCommitRow = (await input.operatorClient.query<{ lsn: string }>("SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn")).rows[0];
    if (postCommitRow?.lsn) commitLsn = postCommitRow.lsn;
  } catch (error) {
    await input.operatorClient.query("ROLLBACK").catch(() => undefined);
    if (ledgerSequence > 0) {
      throw new Error(`M03_BACKFILL_COMMIT_UNCERTAIN:${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    throw error;
  }

  const committed = await input.ledger.commit(input.operationId, {
    transactionId,
    commitLsn,
    committedAt: new Date().toISOString(),
    rowsDigest: expectedRowsDigest,
    receiptDigest,
    progressDigest,
  });

  return {
    operationId: input.operationId,
    transactionId,
    commitLsn,
    planDigest,
    beforeRowsDigest,
    expectedRowsDigest,
    unchangedDataDigest: initialObservation.unchangedDataDigest,
    receiptDigest,
    progressDigest,
    ledgerSequence: committed.sequence,
    ledgerHead: committed.head,
  };
}

export interface BackfillRepairAuthorization {
  readonly active: true;
  readonly principalId: string;
  readonly tenantId: string;
  readonly installationId: string;
  readonly planDigest: string;
  readonly approvalId: string;
  readonly epoch: string;
  readonly expiresAt: string;
}

export interface ExecuteBackfillRecoveryRepairInput {
  readonly operatorClient: ClientBase;
  readonly authority: ObjectStoreRecoveryAuthority;
  readonly ledger: ExternalBackfillLedger;
  readonly proof: SignedRecoveryProof;
  readonly plan: BackfillRecoveryPlan;
  readonly identity: RecoveryDatabaseIdentity;
  readonly sourceTransactionId: string;
  readonly sourcePlanDigest: string;
  readonly physicalDigest: string;
  readonly tableName: string;
  readonly liveAuthorization: BackfillRepairAuthorization;
  readonly observeTargetState: (tx: ClientBase, rowIds: readonly string[]) => Promise<TargetRowObservation>;
  readonly nowMs?: number;
}

export interface BackfillRecoveryRepairResult {
  readonly repairOperationId: string;
  readonly correctiveTransactionId: string;
  readonly commitLsn: string;
  readonly freshEpoch: string;
  readonly authorityState: RecoveryAuthorityState;
  readonly ledgerSequence: number;
  readonly ledgerHead: string;
}

/**
 * Executes authenticated post-PITR forward repair under an enrolled non-superuser operator role,
 * coordinating ObjectStoreRecoveryAuthority (S3 COMPLIANCE CAS) and ExternalBackfillLedger.
 */
export async function executeBackfillRecoveryRepair(
  input: ExecuteBackfillRecoveryRepairInput,
): Promise<BackfillRecoveryRepairResult> {
  const { plan, proof, liveAuthorization } = input;
  if (
    plan.disposition !== "FORWARD_REPAIR" ||
    !plan.repairOperationId ||
    !plan.repairPlanDigest ||
    !plan.approvalId ||
    !plan.expectedReceiptDigest ||
    !plan.expectedProgressDigest ||
    !plan.newEpoch
  ) {
    fail("PLAN_NOT_FORWARD_REPAIR");
  }
  const nowMs = input.nowMs ?? Date.now();
  if (
    liveAuthorization.active !== true ||
    !/^[a-z][a-z0-9_-]{1,62}$/.test(liveAuthorization.principalId) ||
    liveAuthorization.installationId !== plan.installationId ||
    liveAuthorization.tenantId !== plan.tenantId ||
    liveAuthorization.planDigest !== plan.repairPlanDigest ||
    liveAuthorization.approvalId !== plan.approvalId ||
    liveAuthorization.epoch !== plan.newEpoch ||
    !Number.isFinite(Date.parse(liveAuthorization.expiresAt)) ||
    Date.parse(liveAuthorization.expiresAt) <= nowMs
  ) {
    fail("STALE_OR_WRONG_AUTHORIZATION");
  }

  if (!SHA256.test(input.physicalDigest)) fail("INVALID_PHYSICAL_DIGEST");
  await input.authority.verifyProof(proof, {
    challenge: proof.challenge,
    identity: input.identity,
    backupId: proof.backup.backupId,
    restoreTargetName: proof.restore.targetName,
    restoredTimeline: proof.restore.restoredTimeline,
    ledgerId: proof.ledger.ledgerId,
    ledgerSequence: proof.ledger.sequence,
    ledgerHead: proof.ledger.head,
    operationId: plan.sourceOperationId,
    manifestDigest: proof.operation.manifestDigest,
    planDigest: input.sourcePlanDigest,
    tenantId: plan.tenantId,
    resourceId: plan.resourceId,
    column: plan.column,
    expectedRowsDigest: plan.expectedRowsDigest,
    receiptDigest: proof.operation.receiptDigest,
    progressDigest: proof.operation.progressDigest,
    previousEpoch: proof.operation.previousEpoch,
    now: nowMs,
  });
  await verifyEnrolledOperator(input.operatorClient, plan.installationId);

  const rowIds = assertSortedUniqueUuids(plan.rowIds);
  const previousEpoch = proof.operation.previousEpoch;
  const freshEpoch = plan.newEpoch;
  const proofDigest = sha256(stable(proof));

  const repairAdmission: ExternalBackfillRepairAdmission = {
    repairOperationId: plan.repairOperationId,
    sourceOperationId: plan.sourceOperationId,
    sourceTransactionId: input.sourceTransactionId,
    sourcePlanDigest: input.sourcePlanDigest,
    sourceOutcomeDigest: plan.sourceOutcomeDigest,
    installationId: plan.installationId,
    applicationId: plan.applicationId,
    databaseName: plan.databaseName,
    systemIdentifier: input.identity.systemIdentifier,
    tenantId: plan.tenantId,
    resourceId: plan.resourceId,
    column: plan.column,
    targetValue: plan.targetValue,
    rowIds: [...rowIds],
    beforeRowsDigest: plan.beforeRowsDigest,
    unchangedDataDigest: plan.unchangedDataDigest,
    expectedRowsDigest: plan.expectedRowsDigest,
    repairPlanDigest: plan.repairPlanDigest,
    approvalId: plan.approvalId,
    previousEpoch,
    freshEpoch,
    expectedReceiptDigest: plan.expectedReceiptDigest,
    expectedProgressDigest: plan.expectedProgressDigest,
    admittedAt: new Date(nowMs).toISOString(),
  };
  const repairAdmissionDigest = externalBackfillRepairAdmissionDigest(repairAdmission);

  await input.authority.prepareRepair({
    proof,
    repairOperationId: plan.repairOperationId,
    repairPlanDigest: plan.repairPlanDigest,
    repairAdmissionDigest,
    repairRowsDigest: plan.expectedRowsDigest,
    repairReceiptDigest: plan.expectedReceiptDigest,
    repairProgressDigest: plan.expectedProgressDigest,
    approvalId: plan.approvalId,
  });

  const admittedLedger = await input.ledger.admitRepair(repairAdmission);
  const quotedTable = quoteTable(input.operatorClient, input.tableName);
  const quotedCol = input.operatorClient.escapeIdentifier(plan.column);
  const revisionDigest = sha256(stable(["VIBRESS-M03-BACKFILL-REV-V1", plan.repairOperationId, plan.expectedProgressDigest]));

  let correctiveTransactionId = "";
  let commitLsn = "";

  // If PITR rewound pg_control's nextXid to the exact source XID, consuming one aborted tx advances XID cleanly.
  for (let attempt = 0; attempt < 2; attempt++) {
    await input.operatorClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try {
      await input.operatorClient.query("SELECT set_config('vibress.application_id', $1, true), set_config('vibress.tenant_id', $2, true), set_config('vibress.installation_id', $3, true)", [
        plan.applicationId,
        plan.tenantId,
        plan.installationId,
      ]);

      const epochRes = await input.operatorClient.query<{ epoch_id: string; protocol_state: string }>(
        `SELECT epoch_id::text, protocol_state
           FROM public.platform_schema_backfill_recovery_epochs
          WHERE installation_id = $1
          FOR UPDATE`,
        [plan.installationId],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow || epochRow.epoch_id !== previousEpoch) fail("DB_EPOCH_MISMATCH");

      if (epochRow.protocol_state === "ACTIVE") {
        await input.operatorClient.query(
          `UPDATE public.platform_schema_backfill_recovery_epochs
              SET protocol_state = 'RECOVERY_PENDING',
                  pending_operation_id = $2::uuid,
                  pending_fresh_epoch = $3::uuid,
                  pending_proof_digest = $4,
                  pending_source_plan_digest = $5,
                  updated_at = clock_timestamp()
            WHERE installation_id = $1`,
          [plan.installationId, plan.sourceOperationId, freshEpoch, proofDigest, input.sourcePlanDigest],
        );
      } else if (epochRow.protocol_state !== "RECOVERY_PENDING") {
        fail("DB_EPOCH_STATE_INVALID_FOR_REPAIR");
      }

      await input.operatorClient.query(
        `UPDATE public.platform_schema_backfill_recovery_epochs
            SET protocol_state = 'REPAIR_PREPARED',
                pending_repair_operation_id = $2::uuid,
                pending_repair_plan_digest = $3,
                pending_repair_admission_digest = $4,
                pending_approval_id = $5::uuid,
                updated_at = clock_timestamp()
          WHERE installation_id = $1`,
        [plan.installationId, plan.repairOperationId, plan.repairPlanDigest, repairAdmissionDigest, plan.approvalId],
      );

      const beforeObs = await input.observeTargetState(input.operatorClient, rowIds);
      if (computeBackfillRowsDigest(beforeObs.rows) !== plan.beforeRowsDigest || beforeObs.unchangedDataDigest !== plan.unchangedDataDigest) {
        fail("REWOUND_ROW_OR_DATA_DRIFT");
      }

      const txRow = (await input.operatorClient.query<{ txid: string }>("SELECT pg_catalog.txid_current()::text AS txid")).rows[0];
      if (!txRow) fail("TXID_UNAVAILABLE");
      correctiveTransactionId = txRow.txid;
      if (correctiveTransactionId === input.sourceTransactionId) {
        if (attempt === 0) {
          await input.operatorClient.query("ROLLBACK");
          continue;
        }
        fail("CORRECTIVE_XID_COLLISION");
      }

      await input.operatorClient.query(
        `UPDATE ${quotedTable} SET ${quotedCol} = $1 WHERE tenant_id = $2 AND id = ANY($3::uuid[])`,
        [plan.targetValue, plan.tenantId, [...rowIds]],
      );

      const afterObs = await input.observeTargetState(input.operatorClient, rowIds);
      if (computeBackfillRowsDigest(afterObs.rows) !== plan.expectedRowsDigest || afterObs.unchangedDataDigest !== plan.unchangedDataDigest) {
        fail("POST_REPAIR_DIGEST_MISMATCH");
      }

      const lsnRow = (await input.operatorClient.query<{ lsn: string }>("SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn")).rows[0];
      if (!lsnRow) fail("COMMIT_LSN_UNAVAILABLE");
      commitLsn = lsnRow.lsn;

      await input.operatorClient.query(
        `UPDATE public.platform_schema_backfill_recovery_epochs
            SET protocol_state = 'COMMIT_RECONCILIATION',
                pending_transaction_id = $2::xid8,
                updated_at = clock_timestamp()
          WHERE installation_id = $1`,
        [plan.installationId, correctiveTransactionId],
      );

      await input.authority.beginCommitReconciliation({ proof, transactionId: correctiveTransactionId });

      await input.operatorClient.query(
        `INSERT INTO public.platform_schema_backfill_operations (
           installation_id, operation_id, source_operation_id, kind, plan_digest, approval_id,
           manifest_digest, physical_digest, tenant_id, resource_id, column_name, target_value,
           row_ids, before_rows_digest, expected_rows_digest, unchanged_data_digest,
           receipt_digest, progress_digest, recovery_proof_digest, previous_epoch, fresh_epoch,
           transaction_id, external_ledger_id, external_ledger_sequence, external_ledger_head, commit_lsn
         ) VALUES (
           $1, $2::uuid, $3::uuid, 'RECOVERY_REPAIR', $4, $5::uuid,
           $6, $7, $8, $9, $10, $11,
           $12::uuid[], $13, $14, $15,
           $16, $17, $18, $19::uuid, $20::uuid,
           $21::xid8, $22::uuid, $23, $24, $25::pg_lsn
         )`,
        [
          plan.installationId,
          plan.repairOperationId,
          plan.sourceOperationId,
          plan.repairPlanDigest,
          plan.approvalId,
          proof.operation.manifestDigest,
          input.physicalDigest,
          plan.tenantId,
          plan.resourceId,
          plan.column,
          plan.targetValue,
          [...rowIds],
          plan.beforeRowsDigest,
          plan.expectedRowsDigest,
          plan.unchangedDataDigest,
          plan.expectedReceiptDigest,
          plan.expectedProgressDigest,
          proofDigest,
          previousEpoch,
          freshEpoch,
          correctiveTransactionId,
          admittedLedger.scope.ledgerId,
          admittedLedger.sequence,
          admittedLedger.head,
          commitLsn,
        ],
      );

      const existingProgress = await input.operatorClient.query<{ source_operation_id: string }>(
        `SELECT source_operation_id::text FROM public.platform_schema_backfill_progress
          WHERE installation_id = $1 AND source_operation_id = $2::uuid`,
        [plan.installationId, plan.sourceOperationId],
      );
      if (existingProgress.rows.length === 0) {
        await input.operatorClient.query(
          `INSERT INTO public.platform_schema_backfill_progress (
             installation_id, source_operation_id, revision_digest, tenant_id, resource_id,
             column_name, target_value, row_ids, chunks, affected_total, complete, last_operation_id
           ) VALUES (
             $1, $2::uuid, $3, $4, $5, $6, $7, $8::uuid[], 0, 0, false, NULL
           )`,
          [
            plan.installationId,
            plan.sourceOperationId,
            revisionDigest,
            plan.tenantId,
            plan.resourceId,
            plan.column,
            plan.targetValue,
            [...rowIds],
          ],
        );
      }
      await input.operatorClient.query(
        `UPDATE public.platform_schema_backfill_progress
            SET chunks = 1, affected_total = $3, complete = true, last_operation_id = $4::uuid, updated_at = clock_timestamp()
          WHERE installation_id = $1 AND source_operation_id = $2::uuid`,
        [plan.installationId, plan.sourceOperationId, rowIds.length, plan.repairOperationId],
      );

      await input.operatorClient.query("COMMIT");
      const postCommitRow = (await input.operatorClient.query<{ lsn: string }>("SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn")).rows[0];
      if (postCommitRow?.lsn) commitLsn = postCommitRow.lsn;
      break;
    } catch (error) {
      await input.operatorClient.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  const committedLedger = await input.ledger.commitRepair(plan.repairOperationId, {
    correctiveTransactionId,
    commitLsn,
    committedAt: new Date().toISOString(),
    rowsDigest: plan.expectedRowsDigest,
    receiptDigest: plan.expectedReceiptDigest,
    progressDigest: plan.expectedProgressDigest,
  });

  const databaseJournalDigest = computeBackfillDatabaseJournalDigest({
    installationId: plan.installationId,
    operationId: plan.repairOperationId,
    sourceOperationId: plan.sourceOperationId,
    kind: "RECOVERY_REPAIR",
    transactionId: correctiveTransactionId,
    commitLsn,
    rowsDigest: plan.expectedRowsDigest,
    receiptDigest: plan.expectedReceiptDigest,
    progressDigest: plan.expectedProgressDigest,
    previousEpoch,
    freshEpoch,
  });

  const authorityState = await input.authority.activateAfterReconciliation(proof, {
    version: 1,
    identity: input.identity,
    sourceOperationId: plan.sourceOperationId,
    repairOperationId: plan.repairOperationId,
    transactionId: correctiveTransactionId,
    planDigest: plan.repairPlanDigest,
    rowsDigest: plan.expectedRowsDigest,
    receiptDigest: plan.expectedReceiptDigest,
    progressDigest: plan.expectedProgressDigest,
    approvalId: plan.approvalId,
    repairAdmissionDigest,
    ledger: {
      ledgerId: committedLedger.scope.ledgerId,
      sequence: committedLedger.sequence,
      head: committedLedger.head,
      operationId: plan.repairOperationId,
      outcome: "COMMITTED",
    },
    databaseJournalDigest,
  });

  await input.operatorClient.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    await input.operatorClient.query("SELECT set_config('vibress.installation_id', $1, true)", [plan.installationId]);
    const activatedRow = await input.operatorClient.query(
      `UPDATE public.platform_schema_backfill_recovery_epochs
          SET epoch_id = $2::uuid,
              proof_digest = $3,
              protocol_state = 'ACTIVE',
              pending_operation_id = NULL,
              pending_repair_operation_id = NULL,
              pending_fresh_epoch = NULL,
              pending_proof_digest = NULL,
              pending_source_plan_digest = NULL,
              pending_repair_plan_digest = NULL,
              pending_repair_admission_digest = NULL,
              pending_approval_id = NULL,
              pending_transaction_id = NULL,
              updated_at = clock_timestamp()
        WHERE installation_id = $1 AND protocol_state = 'COMMIT_RECONCILIATION'`,
      [plan.installationId, freshEpoch, proofDigest],
    );
    if (activatedRow.rowCount !== 1) {
      fail("REPAIR_EPOCH_ACTIVATION_ROWCOUNT");
    }
    await input.operatorClient.query("COMMIT");
  } catch (error) {
    await input.operatorClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  return {
    repairOperationId: plan.repairOperationId,
    correctiveTransactionId,
    commitLsn,
    freshEpoch,
    authorityState,
    ledgerSequence: committedLedger.sequence,
    ledgerHead: committedLedger.head,
  };
}

export interface ReconcileUncertainBackfillCommitInput {
  readonly operatorClient: ClientBase;
  readonly authority: ObjectStoreRecoveryAuthority;
  readonly ledger: ExternalBackfillLedger;
  readonly operationId: string;
  readonly installationId: string;
  readonly applicationId: string;
  readonly expectedEpoch: string;
  readonly observeTargetState: (tx: ClientBase, rowIds: readonly string[]) => Promise<TargetRowObservation>;
}

export interface ReconcileUncertainBackfillCommitResult {
  readonly status: "SETTLED_COMMITTED" | "SETTLED_ROLLED_BACK";
  readonly operationId: string;
  readonly ledgerSequence: number;
  readonly ledgerHead: string;
}

/**
 * Executable uncertain-COMMIT reconciliation for an ADMITTED BACKFILL operation
 * whose PostgreSQL COMMIT acknowledgment was lost or process crashed pre-settlement.
 * Inspects PostgreSQL receipt + target rows under REPEATABLE READ and deterministically
 * settles the external ledger to COMMITTED or ROLLED_BACK.
 */
export async function reconcileUncertainBackfillCommit(
  input: ReconcileUncertainBackfillCommitInput,
): Promise<ReconcileUncertainBackfillCommitResult> {
  if (!UUID.test(input.operationId) || !UUID.test(input.expectedEpoch)) {
    fail("INVALID_OPERATION_IDENTIFIERS");
  }
  const authorityState = await input.authority.recoveryState();
  if (authorityState.revoked || authorityState.state !== "ACTIVE" || authorityState.activeEpoch !== input.expectedEpoch) {
    fail("RECOVERY_AUTHORITY_NOT_ACTIVE");
  }
  await verifyEnrolledOperator(input.operatorClient, input.installationId);

  const snapshot = await input.ledger.snapshot();
  const entry = snapshot.operations.find((op) => op.admission.operationId === input.operationId);
  if (!entry) {
    fail("UNCERTAIN_OPERATION_NOT_FOUND");
  }
  if (entry.outcome === "COMMITTED") {
    return {
      status: "SETTLED_COMMITTED",
      operationId: input.operationId,
      ledgerSequence: snapshot.sequence,
      ledgerHead: snapshot.head,
    };
  }
  if (entry.outcome === "ROLLED_BACK") {
    return {
      status: "SETTLED_ROLLED_BACK",
      operationId: input.operationId,
      ledgerSequence: snapshot.sequence,
      ledgerHead: snapshot.head,
    };
  }

  const { admission } = entry;
  await input.operatorClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  let receiptRow: {
    operation_id: string;
    plan_digest: string;
    expected_rows_digest: string;
    receipt_digest: string;
    progress_digest: string;
    transaction_id: string;
    commit_lsn: string;
  } | undefined;
  let observed: TargetRowObservation;
  let observedLsn: string;
  let xactStatus: string | null;
  try {
    await input.operatorClient.query(
      "SELECT set_config('vibress.application_id', $1, true), set_config('vibress.tenant_id', $2, true), set_config('vibress.installation_id', $3, true)",
      [input.applicationId, admission.tenantId, input.installationId],
    );
    const xactRes = await input.operatorClient.query<{ xact_status: string | null }>(
      "SELECT pg_catalog.pg_xact_status($1::xid8)::text AS xact_status",
      [admission.transactionId],
    );
    xactStatus = xactRes.rows[0]?.xact_status ?? null;
    const opRes = await input.operatorClient.query<{
      operation_id: string;
      plan_digest: string;
      expected_rows_digest: string;
      receipt_digest: string;
      progress_digest: string;
      transaction_id: string;
      commit_lsn: string;
    }>(
      `SELECT operation_id::text, plan_digest, expected_rows_digest, receipt_digest,
              progress_digest, transaction_id::text, commit_lsn::text
         FROM public.platform_schema_backfill_operations
        WHERE installation_id = $1 AND operation_id = $2::uuid`,
      [input.installationId, input.operationId],
    );
    receiptRow = opRes.rows[0];
    observed = await input.observeTargetState(input.operatorClient, admission.rowIds);
    observedLsn =
      (await input.operatorClient.query<{ lsn: string }>("SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn")).rows[0]
        ?.lsn ?? "0/0";
    await input.operatorClient.query("COMMIT");
  } catch (error) {
    await input.operatorClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  if (xactStatus === "in progress") {
    throw new Error("M03_BACKFILL_COMMIT_STILL_IN_FLIGHT");
  }
  if (xactStatus !== "committed" && xactStatus !== "aborted") {
    throw new Error(`M03_BACKFILL_COMMIT_XACT_INDETERMINATE:${String(xactStatus)}`);
  }

  const observedDigest = computeBackfillRowsDigest(observed.rows);
  if (receiptRow) {
    if (xactStatus === "aborted") {
      throw new Error("M03_BACKFILL_RECONCILE_DIVERGENCE:ABORTED_XACT_WITH_RECEIPT");
    }
    if (
      receiptRow.plan_digest !== admission.planDigest ||
      receiptRow.transaction_id !== admission.transactionId ||
      receiptRow.expected_rows_digest !== admission.expectedRowsDigest ||
      receiptRow.receipt_digest !== admission.expectedReceiptDigest ||
      receiptRow.progress_digest !== admission.expectedProgressDigest ||
      observedDigest !== admission.expectedRowsDigest ||
      observed.unchangedDataDigest !== admission.unchangedDataDigest
    ) {
      throw new Error("M03_BACKFILL_RECONCILE_DIVERGENCE:COMMITTED_RECEIPT_MISMATCH");
    }
    const settled = await input.ledger.commit(input.operationId, {
      transactionId: receiptRow.transaction_id,
      commitLsn: receiptRow.commit_lsn,
      committedAt: new Date().toISOString(),
      rowsDigest: admission.expectedRowsDigest,
      receiptDigest: admission.expectedReceiptDigest,
      progressDigest: admission.expectedProgressDigest,
    });
    return {
      status: "SETTLED_COMMITTED",
      operationId: input.operationId,
      ledgerSequence: settled.sequence,
      ledgerHead: settled.head,
    };
  }

  if (xactStatus === "committed") {
    throw new Error("M03_BACKFILL_RECONCILE_DIVERGENCE:COMMITTED_XACT_WITHOUT_RECEIPT");
  }
  if (
    observedDigest !== admission.beforeRowsDigest ||
    observed.unchangedDataDigest !== admission.unchangedDataDigest
  ) {
    throw new Error("M03_BACKFILL_RECONCILE_DIVERGENCE:ABSENT_RECEIPT_BUT_ROWS_MUTATED");
  }
  const evidenceDigest = sha256(
    stable([
      "VIBRESS-M03-BACKFILL-ROLLBACK-EVIDENCE-V1",
      input.operationId,
      admission.transactionId,
      observedLsn,
      observedDigest,
      observed.unchangedDataDigest,
    ]),
  );
  const rolledBack = await input.ledger.rollback(input.operationId, evidenceDigest);
  return {
    status: "SETTLED_ROLLED_BACK",
    operationId: input.operationId,
    ledgerSequence: rolledBack.sequence,
    ledgerHead: rolledBack.head,
  };
}

export interface ReconcileRepairCommitInput {
  readonly operatorClient: ClientBase;
  readonly authority: ObjectStoreRecoveryAuthority;
  readonly ledger: ExternalBackfillLedger;
  readonly proof: SignedRecoveryProof;
  readonly identity: RecoveryDatabaseIdentity;
  readonly installationId: string;
  readonly applicationId: string;
  readonly repairOperationId: string;
}

/**
 * Crash-recovery reconciliation for a RECOVERY_REPAIR stuck in `COMMIT_RECONCILIATION`
 * after the DB repair transaction committed (or rolled back) prior to completing
 * external ledger settlement, authority activation, and DB `ACTIVE` transition.
 */
export async function reconcileRepairCommitReconciliation(
  input: ReconcileRepairCommitInput,
): Promise<BackfillRecoveryRepairResult> {
  if (!UUID.test(input.repairOperationId)) {
    fail("INVALID_OPERATION_IDENTIFIERS");
  }
  await verifyEnrolledOperator(input.operatorClient, input.installationId);

  await input.operatorClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  let epochState: {
    epoch_id: string;
    protocol_state: string;
    pending_repair_operation_id: string | null;
    pending_fresh_epoch: string | null;
    pending_proof_digest: string | null;
    pending_repair_plan_digest: string | null;
    pending_repair_admission_digest: string | null;
    pending_approval_id: string | null;
    pending_transaction_id: string | null;
  } | undefined;
  let repairReceipt: {
    source_operation_id: string;
    plan_digest: string;
    approval_id: string;
    expected_rows_digest: string;
    receipt_digest: string;
    progress_digest: string;
    fresh_epoch: string;
    previous_epoch: string;
    transaction_id: string;
    commit_lsn: string;
  } | undefined;
  try {
    await input.operatorClient.query(
      "SELECT set_config('vibress.application_id', $1, true), set_config('vibress.installation_id', $2, true)",
      [input.applicationId, input.installationId],
    );
    epochState = (
      await input.operatorClient.query<{
        epoch_id: string;
        protocol_state: string;
        pending_repair_operation_id: string | null;
        pending_fresh_epoch: string | null;
        pending_proof_digest: string | null;
        pending_repair_plan_digest: string | null;
        pending_repair_admission_digest: string | null;
        pending_approval_id: string | null;
        pending_transaction_id: string | null;
      }>(
        `SELECT epoch_id::text, protocol_state, pending_repair_operation_id::text,
                pending_fresh_epoch::text, pending_proof_digest, pending_repair_plan_digest,
                pending_repair_admission_digest, pending_approval_id::text, pending_transaction_id::text
           FROM public.platform_schema_backfill_recovery_epochs
          WHERE installation_id = $1`,
        [input.installationId],
      )
    ).rows[0];
    repairReceipt = (
      await input.operatorClient.query<{
        source_operation_id: string;
        plan_digest: string;
        approval_id: string;
        expected_rows_digest: string;
        receipt_digest: string;
        progress_digest: string;
        fresh_epoch: string;
        previous_epoch: string;
        transaction_id: string;
        commit_lsn: string;
      }>(
        `SELECT source_operation_id::text, plan_digest, approval_id::text, expected_rows_digest,
                receipt_digest, progress_digest, fresh_epoch::text, previous_epoch::text,
                transaction_id::text, commit_lsn::text
           FROM public.platform_schema_backfill_operations
          WHERE installation_id = $1 AND operation_id = $2::uuid AND kind = 'RECOVERY_REPAIR'`,
        [input.installationId, input.repairOperationId],
      )
    ).rows[0];
    await input.operatorClient.query("COMMIT");
  } catch (error) {
    await input.operatorClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  if (
    !epochState ||
    epochState.protocol_state !== "COMMIT_RECONCILIATION" ||
    epochState.pending_repair_operation_id !== input.repairOperationId ||
    !repairReceipt
  ) {
    throw new Error("M03_BACKFILL_RECONCILE_DIVERGENCE:REPAIR_NOT_COMMITTED_IN_DB");
  }

  const proofDigest = sha256(stable(["VIBRESS-M03-RECOVERY-PROOF-V1", input.proof]));
  if (
    epochState.pending_proof_digest !== proofDigest ||
    epochState.pending_fresh_epoch !== repairReceipt.fresh_epoch ||
    epochState.pending_repair_plan_digest !== repairReceipt.plan_digest ||
    epochState.pending_approval_id !== repairReceipt.approval_id ||
    epochState.pending_transaction_id !== repairReceipt.transaction_id ||
    !epochState.pending_repair_admission_digest
  ) {
    throw new Error("M03_BACKFILL_RECONCILE_DIVERGENCE:REPAIR_EPOCH_METADATA_MISMATCH");
  }

  const committedLedger = await input.ledger.commitRepair(input.repairOperationId, {
    correctiveTransactionId: repairReceipt.transaction_id,
    commitLsn: repairReceipt.commit_lsn,
    committedAt: new Date().toISOString(),
    rowsDigest: repairReceipt.expected_rows_digest,
    receiptDigest: repairReceipt.receipt_digest,
    progressDigest: repairReceipt.progress_digest,
  });

  const databaseJournalDigest = computeBackfillDatabaseJournalDigest({
    installationId: input.installationId,
    operationId: input.repairOperationId,
    sourceOperationId: repairReceipt.source_operation_id,
    kind: "RECOVERY_REPAIR",
    transactionId: repairReceipt.transaction_id,
    commitLsn: repairReceipt.commit_lsn,
    rowsDigest: repairReceipt.expected_rows_digest,
    receiptDigest: repairReceipt.receipt_digest,
    progressDigest: repairReceipt.progress_digest,
    previousEpoch: repairReceipt.previous_epoch,
    freshEpoch: repairReceipt.fresh_epoch,
  });

  const currentAuthority = await input.authority.recoveryState();
  const authorityState =
    currentAuthority.state === "ACTIVE" && currentAuthority.activeEpoch === repairReceipt.fresh_epoch
      ? currentAuthority
      : await input.authority.activateAfterReconciliation(input.proof, {
          version: 1,
          identity: input.identity,
          sourceOperationId: repairReceipt.source_operation_id,
          repairOperationId: input.repairOperationId,
          transactionId: repairReceipt.transaction_id,
          planDigest: repairReceipt.plan_digest,
          rowsDigest: repairReceipt.expected_rows_digest,
          receiptDigest: repairReceipt.receipt_digest,
          progressDigest: repairReceipt.progress_digest,
          approvalId: repairReceipt.approval_id,
          repairAdmissionDigest: epochState.pending_repair_admission_digest,
          ledger: {
            ledgerId: committedLedger.scope.ledgerId,
            sequence: committedLedger.sequence,
            head: committedLedger.head,
            operationId: input.repairOperationId,
            outcome: "COMMITTED",
          },
          databaseJournalDigest,
        });

  await input.operatorClient.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    await input.operatorClient.query("SELECT set_config('vibress.installation_id', $1, true)", [input.installationId]);
    const activatedRow = await input.operatorClient.query(
      `UPDATE public.platform_schema_backfill_recovery_epochs
          SET epoch_id = $2::uuid,
              proof_digest = $3,
              protocol_state = 'ACTIVE',
              pending_operation_id = NULL,
              pending_repair_operation_id = NULL,
              pending_fresh_epoch = NULL,
              pending_proof_digest = NULL,
              pending_source_plan_digest = NULL,
              pending_repair_plan_digest = NULL,
              pending_repair_admission_digest = NULL,
              pending_approval_id = NULL,
              pending_transaction_id = NULL,
              updated_at = clock_timestamp()
        WHERE installation_id = $1 AND protocol_state = 'COMMIT_RECONCILIATION'`,
      [input.installationId, repairReceipt.fresh_epoch, proofDigest],
    );
    if (activatedRow.rowCount !== 1) {
      fail("REPAIR_EPOCH_ACTIVATION_ROWCOUNT");
    }
    await input.operatorClient.query("COMMIT");
  } catch (error) {
    await input.operatorClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  }

  return {
    repairOperationId: input.repairOperationId,
    correctiveTransactionId: repairReceipt.transaction_id,
    commitLsn: repairReceipt.commit_lsn,
    freshEpoch: repairReceipt.fresh_epoch,
    authorityState,
    ledgerSequence: committedLedger.sequence,
    ledgerHead: committedLedger.head,
  };
}
