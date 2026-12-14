import {
  NonRewindableIamAuthority,
  NonRewindableIamError,
  verifyAndConsumeOidcOperationApproval,
  type LiveOidcActorVerifier,
  type NonRewindableOidcApprovalRecord,
  type OidcApprovalVerificationKey,
  type OidcOperationActor,
} from "@vibress/security";
import {
  planBackfillRecovery,
  type BackfillRecoveryPlan,
  type BackfillRecoveryPlanInput,
} from "./platform-schema-backfill-recovery-planner";

export interface PlanBackfillRecoveryWithOidcInput {
  readonly planInput: BackfillRecoveryPlanInput;
  readonly iamAuthority: NonRewindableIamAuthority;
  readonly actor: OidcOperationActor;
  readonly authorityEpoch: number;
  readonly ledgerHead: string;
  readonly verificationKeys?: readonly OidcApprovalVerificationKey[];
  readonly liveVerifier?: LiveOidcActorVerifier;
}

export interface AuthorizedBackfillRecoveryPlan {
  readonly plan: BackfillRecoveryPlan;
  readonly approval: NonRewindableOidcApprovalRecord | null;
}

/**
 * Wraps the pure backfill recovery planner with mandatory, single-use,
 * non-rewindable OIDC-bound operation approval verification whenever
 * `FORWARD_REPAIR` is required.
 */
export async function planBackfillRecoveryWithOidcApproval(
  input: PlanBackfillRecoveryWithOidcInput,
): Promise<AuthorizedBackfillRecoveryPlan> {
  const plan = planBackfillRecovery(input.planInput);
  if (plan.disposition === "ALREADY_COMPLETE") {
    return { plan, approval: null };
  }
  if (!plan.approvalId || !plan.repairOperationId || !plan.repairPlanDigest) {
    throw new NonRewindableIamError(
      "APPROVAL_BINDING_MISMATCH",
      "FORWARD_REPAIR plan missing required repairOperationId/repairPlanDigest/approvalId",
    );
  }
  const approval = await verifyAndConsumeOidcOperationApproval({
    authority: input.iamAuthority,
    approvalId: plan.approvalId,
    expectedActor: input.actor,
    expectedBinding: {
      applicationId: plan.applicationId,
      installationId: plan.installationId,
      tenantId: plan.tenantId,
      operationId: plan.repairOperationId,
      operationKind: "RECOVERY_REPAIR",
      planDigest: plan.repairPlanDigest,
      targetDigest: input.planInput.currentManifestDigest,
      authorityEpoch: input.authorityEpoch,
      ledgerHead: input.ledgerHead,
    },
    ...(input.verificationKeys !== undefined
      ? { verificationKeys: input.verificationKeys }
      : {}),
    ...(input.liveVerifier !== undefined
      ? { liveVerifier: input.liveVerifier }
      : {}),
  });
  return { plan, approval };
}
