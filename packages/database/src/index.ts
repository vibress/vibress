import * as schema from "./schema";

export { getDbPool, getDb, closeDbPool, createOperatorDb } from "./connection";
export { Client, Pool } from "pg";
export { schema };
export * from "./schema";
export { runMigrations } from "./migrate";
export { planBackfillRecovery, type BackfillRecoveryPlan, type BackfillRecoveryPlanInput, type BackfillRecoveryRefusal } from "./platform-schema-backfill-recovery-planner";
export {
  collectTrustedBackfillRestoreEvidence,
  restoreControllerRecordMessage,
  verifyRestoreControllerRecord,
  type RestoreControllerRecord,
  type TrustedRestoreCollectorConfig,
  type VerifiedBackfillRestoreEvidence,
} from "./platform-schema-backfill-recovery-evidence";
export {
  provisionRuntimeRole,
  readRuntimeRoleConfig,
  type RuntimeRoleConfig,
} from "./runtime-role";
export {
  assertSafePlatformRuntimeRole,
  provisionPlatformRuntimeRole,
  readPlatformRuntimeRoleConfig,
  UnsafePlatformRuntimeRoleError,
  type PlatformRuntimeRoleConfig,
  type PlatformRuntimeRoleViolation,
  type PlatformRuntimeRoleViolationCode,
  type PlatformRoleAssertionOptions,
  type PlatformRoleProfile,
  type RuntimeRoleAttributes,
} from "./platform-runtime-role";
export { PlatformInstallationTenantResolver } from "./platform-installation-tenant-resolver";
export {
  PlatformOidcPrincipalResolver,
  PlatformOidcIdentityIntegrityError,
  assertSafePlatformOidcIdentityReaderRole,
  provisionPlatformOidcIdentityReaderRole,
  PLATFORM_OIDC_IDENTITY_READER_PRIVILEGE_CONTRACT,
} from "./platform-oidc-principal-resolver";
export {
  assertSafePlatformMembershipReaderRole,
  provisionPlatformMembershipReaderRole,
  readPlatformMembershipReaderConfig,
  type PlatformMembershipReaderConfig,
} from "./platform-membership-reader";
export {
  assertSafePlatformDeploymentVerifierRole,
  provisionPlatformDeploymentVerifierRole,
  readPlatformDeploymentVerifierConfig,
  type PlatformDeploymentVerifierConfig,
} from "./platform-deployment-verifier";
export {
  assertValidRuntimePrivilegeContract,
  REFERENCE_CRM_RUNTIME_PRIVILEGE_CONTRACT,
  type PlatformRuntimePrivilegeContract,
  type RuntimeFunctionGrant,
  type RuntimeRelationGrant,
  type RuntimeRelationKind,
  type RuntimeRelationPrivilege,
  type RuntimeSequenceGrant,
  type RuntimeSequencePrivilege,
} from "./platform-runtime-privilege-contract";
export {
  DeploymentVerificationError,
  computePublicKeySha256,
  verifyArtifactProvenanceAttestation,
  verifyDeploymentIdentity,
  verifyRuntimeDeploymentIdentity,
  type ArtifactProvenanceAttestation,
  type DeploymentRolloutWindowRecord,
  type VerifiedDeploymentIdentity,
  type VerifyArtifactProvenanceInput,
  type VerifyDeploymentIdentityOptions,
} from "./platform-deployment-verification";
export {
  ApplicationRegistrationDriftError,
  ApplicationRegistrationIntegrityError,
  ApplicationRegistrationMissingError,
  InstallationApplicationMissingError,
  InstallationChangeInputError,
  InstallationMismatchError,
  InstallationUpdateRequiredError,
  PlatformMembershipResolver,
  PostgresApplicationRegistryStore,
  RegistryActorRequiredError,
  UnexpectedApplicationRegistrationError,
  type ApplicationRegistrationRecord,
  type InstallationChangeKind,
  type InstallationChangeRecord,
  type InstallationRegistrationInput,
  type InstallationRegistrationRecord,
  type InstallationUpdateInput,
  type RegistryChangeKind,
  type RegistryChangeRecord,
  type RegistryQueryable,
  type RegistrySyncOptions,
  type RegistrySyncOutcome,
  type RegistrySyncResult,
} from "./platform-application-registry";
export { seedDatabase, SYSTEM_ROLES, SYSTEM_PERMISSIONS } from "./seed";
export { seedFixturePost, TARGET_POST_ID } from "./seed-fixture-post";
export * from "./transaction";
export {
  buildRestoreControllerObservationFromEvidence,
  computeBackfillDatabaseJournalDigest,
  computeBackfillOperationReceiptDigest,
  computeBackfillPlanDigest,
  computeBackfillProgressDigest,
  computeBackfillRowsDigest,
  executeBackfillRecoveryRepair,
  executeTransactionalBackfill,
  reconcileRepairCommitReconciliation,
  reconcileUncertainBackfillCommit,
  signRestoreControllerRecord,
  type BackfillRecoveryRepairResult,
  type BackfillRepairAuthorization,
  type ExecuteBackfillRecoveryRepairInput,
  type ReconcileRepairCommitInput,
  type ReconcileUncertainBackfillCommitInput,
  type ReconcileUncertainBackfillCommitResult,
  type TargetRowObservation,
  type TransactionalBackfillInput,
  type TransactionalBackfillResult,
} from "./platform-schema-backfill-recovery-writer";
export { checkDatabaseSchemaReady, assertDatabaseSchemaReady } from "./schema-safety";
export {
  PostgresReadyV2AuthorityFence,
  type PostgresReadyV2AuthorityFenceOptions,
} from "./ready-v2-authority-fence";
export {
  planBackfillRecoveryWithOidcApproval,
  type AuthorizedBackfillRecoveryPlan,
  type PlanBackfillRecoveryWithOidcInput,
} from "./oidc-authorized-backfill-recovery";
export { eq, and, or, inArray, notInArray, desc, asc, isNull, isNotNull, ilike, sql } from "drizzle-orm";
export {
  DEFAULT_OIDC_ALGORITHMS,
  IdentityDeniedError,
  InvalidOidcJwkSetError,
  InvalidOidcTokenError,
  NonRewindableIamAuthority,
  NonRewindableIamError,
  OIDC_APPLICATION_CLAIM,
  OIDC_INSTALLATION_CLAIM,
  OidcPrincipalVerifier as SecurityOidcPrincipalVerifier,
  OidcProviderClient,
  ProductionOidcAuthenticationAdapter as SecurityProductionOidcAuthenticationAdapter,
  computeOidcApprovalDigest,
  createApprovalId,
  deriveOidcPrincipalId,
  hashOidcTokenForApproval,
  issueOidcOperationApproval,
  membershipKey,
  oidcIdentityKey,
  verifyAndConsumeOidcOperationApproval,
  type ApprovedJwksSource,
  type DatabaseIamSnapshotToVerify,
  type IdentityDenialCode,
  type InstallationTenantAuthority,
  type LiveOidcActorVerifier,
  type NonRewindableIamErrorCode,
  type NonRewindableIamState,
  type NonRewindableInstallationTenantBinding,
  type NonRewindableMembershipRecord,
  type NonRewindableOidcApprovalRecord,
  type NonRewindableOidcIdentityRecord,
  type NonRewindablePrincipalRevocation,
  type OidcAlgorithm,
  type OidcApprovalSigningKey,
  type OidcApprovalVerificationKey,
  type OidcJwk,
  type OidcJwks,
  type OidcMembershipSnapshot,
  type OidcOperationActor,
  type OidcOperationBinding,
  type OidcOperationKind,
  type OidcPrincipalKind,
  type OidcPrincipalResolver,
  type OidcPrincipalVerifierConfig,
  type OidcProviderClientConfig,
  type OidcScopeResolver,
  type OidcTokenViolationCode,
  type OidcVerifiedPrincipal,
  type ProductionOidcConfig as SecurityProductionOidcConfig,
  type RevocationAuthority,
} from "@vibress/security";

