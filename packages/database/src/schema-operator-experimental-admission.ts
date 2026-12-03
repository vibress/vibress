// Legacy V1 test-only observation contract. No V2 or serving registration.
import { TenantUnitOfWork,type ScopedTransaction,type VerifiedScope } from "@vibress/tenancy";
import type { DisposableDurableRecoveryAuthority } from "./schema-operator-experimental-durable-authority";
export interface ExperimentalAdmissionTarget {
  readonly applicationId:string;
  readonly installationId:string;
  readonly databaseName:string;
  readonly databaseOid:string;
  readonly systemIdentifier:string;
  readonly timeline:number;
  readonly manifestDigest:string;
  readonly runtimeRole:string;
  readonly epoch:string;
  readonly tenantId:string;
  readonly principalId:string;
  readonly confirm:"DISPOSABLE_ONLY";
}
function mismatch():never{throw Error("EXPERIMENTAL_PERSISTED_ADMISSION_SCOPE_MISMATCH");}
export async function verifyExperimentalAdmissionConnection(tx:ScopedTransaction,target:ExperimentalAdmissionTarget):Promise<void>{
  if(tx.scope.applicationId!==target.applicationId||tx.scope.tenantId!==target.tenantId||
    tx.scope.principal.id!==target.principalId||!tx.scope.authorization.allowed)return mismatch();
  const rows=(await tx.query<{version:number;application_id:string;installation_id:string;epoch_id:string;database_name:string;database_oid:string;system_identifier:string;timeline:number;manifest_digest:string;current_role:string;session_role:string;isolation:string;scope_application_id:string|null;scope_tenant_id:string|null;scope_principal_id:string|null}>(
    "SELECT o.*,current_user AS current_role,session_user AS session_role,current_setting('transaction_isolation') AS isolation,"+
    "current_setting('vibress.application_id',true) AS scope_application_id,current_setting('vibress.tenant_id',true) AS scope_tenant_id,"+
    "current_setting('vibress.principal_id',true) AS scope_principal_id FROM public.s03_p06_admission_observation_v1() o"
  )).rows;
  const row=rows[0];
  if(rows.length!==1||!row||row.version!==1||row.application_id!==target.applicationId||
    row.installation_id!==target.installationId||row.epoch_id!==target.epoch||row.database_name!==target.databaseName||
    row.database_oid!==target.databaseOid||row.system_identifier!==target.systemIdentifier||row.timeline!==target.timeline||
    row.manifest_digest!==target.manifestDigest||row.current_role!==target.runtimeRole||row.session_role!==target.runtimeRole||
    row.scope_application_id!==target.applicationId||row.scope_tenant_id!==target.tenantId||row.scope_principal_id!==target.principalId||
    row.isolation!=="read committed")return mismatch();
}
export async function runExperimentalRecoveryUnit<T>(
  authority:DisposableDurableRecoveryAuthority,runner:TenantUnitOfWork,expected:ExperimentalAdmissionTarget,
  scope:VerifiedScope,work:(transaction:ScopedTransaction)=>Promise<T>,
):Promise<T>{
  if(scope.applicationId!==expected.applicationId||scope.tenantId!==expected.tenantId||
    scope.principal.id!==expected.principalId||!scope.authorization.allowed)return mismatch();
  return await authority.withExperimentalBusinessAdmission(expected,runner,scope,work);
}
