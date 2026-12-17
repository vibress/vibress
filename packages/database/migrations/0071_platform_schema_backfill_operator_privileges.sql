-- D02-C01: installation-scoped, operator-only PostgreSQL access to BACKFILL
-- recovery metadata. This grants no repair entry point and no target-table DML.
-- Database grants do not replace live IAM, approval, fencing, or writer checks.

CREATE TABLE public.platform_schema_backfill_operator_enrollments (
  installation_id text PRIMARY KEY
    REFERENCES public.platform_schema_registry(installation_id) ON DELETE RESTRICT,
  operator_role text NOT NULL UNIQUE,
  privilege_profile text NOT NULL DEFAULT 'D02_C01_V1'
    CHECK (privilege_profile = 'D02_C01_V1'),
  enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON public.platform_schema_backfill_operator_enrollments,
  public.platform_schema_backfill_recovery_epochs,
  public.platform_schema_backfill_operations,
  public.platform_schema_backfill_progress FROM PUBLIC;

-- Row security is installation-bound to the original authenticated login.
-- session_user, rather than current_user, prevents SET ROLE or inherited ACLs
-- from turning a worker/runtime connection into the enrolled operator.
ALTER TABLE public.platform_schema_backfill_operator_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_schema_backfill_operator_enrollments FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_schema_backfill_operator_enrollment_scope
  ON public.platform_schema_backfill_operator_enrollments
  FOR ALL TO PUBLIC
  USING (
    session_user = operator_role OR session_user = pg_catalog.pg_get_userbyid(
      (SELECT c.relowner FROM pg_catalog.pg_class c
        WHERE c.oid = 'public.platform_schema_backfill_operator_enrollments'::pg_catalog.regclass))
  )
  WITH CHECK (
    session_user = operator_role OR session_user = pg_catalog.pg_get_userbyid(
      (SELECT c.relowner FROM pg_catalog.pg_class c
        WHERE c.oid = 'public.platform_schema_backfill_operator_enrollments'::pg_catalog.regclass))
  );

ALTER TABLE public.platform_schema_backfill_recovery_epochs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_schema_backfill_recovery_epochs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.platform_schema_backfill_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_schema_backfill_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.platform_schema_backfill_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_schema_backfill_progress FORCE ROW LEVEL SECURITY;

CREATE POLICY platform_schema_backfill_epoch_installation_scope
  ON public.platform_schema_backfill_recovery_epochs FOR ALL TO PUBLIC
  USING (
    session_user = pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.oid = 'public.platform_schema_backfill_recovery_epochs'::pg_catalog.regclass))
    OR EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
      WHERE e.installation_id = platform_schema_backfill_recovery_epochs.installation_id
        AND e.operator_role = session_user)
  )
  WITH CHECK (
    session_user = pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.oid = 'public.platform_schema_backfill_recovery_epochs'::pg_catalog.regclass))
    OR EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
      WHERE e.installation_id = platform_schema_backfill_recovery_epochs.installation_id
        AND e.operator_role = session_user)
  );
CREATE POLICY platform_schema_backfill_operation_installation_scope
  ON public.platform_schema_backfill_operations FOR ALL TO PUBLIC
  USING (
    session_user = pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.oid = 'public.platform_schema_backfill_operations'::pg_catalog.regclass))
    OR EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
      WHERE e.installation_id = platform_schema_backfill_operations.installation_id
        AND e.operator_role = session_user)
  )
  WITH CHECK (
    session_user = pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.oid = 'public.platform_schema_backfill_operations'::pg_catalog.regclass))
    OR EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
      WHERE e.installation_id = platform_schema_backfill_operations.installation_id
        AND e.operator_role = session_user)
  );
CREATE POLICY platform_schema_backfill_progress_installation_scope
  ON public.platform_schema_backfill_progress FOR ALL TO PUBLIC
  USING (
    session_user = pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.oid = 'public.platform_schema_backfill_progress'::pg_catalog.regclass))
    OR EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
      WHERE e.installation_id = platform_schema_backfill_progress.installation_id
        AND e.operator_role = session_user)
  )
  WITH CHECK (
    session_user = pg_catalog.pg_get_userbyid((SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.oid = 'public.platform_schema_backfill_progress'::pg_catalog.regclass))
    OR EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
      WHERE e.installation_id = platform_schema_backfill_progress.installation_id
        AND e.operator_role = session_user)
  );

-- This is a provisioning-only function called by the registry INSERT trigger
-- and by the migration backfill. It is not an application repair API. The
-- function owner is the trusted table owner; execution is not granted to app,
-- worker, or operator roles. All GRANT/REVOKE and enrollment writes are part
-- of the caller's transaction.
CREATE FUNCTION public.platform_schema_enroll_backfill_operator_v1(p_installation_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  installation record;
  operator_oid oid;
  runtime_oid oid;
  registry_owner text;
  registry_owner_super boolean;
  membership_found boolean;
  relation_name text;
  column_name text;
  existing_operator text;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO registry_owner
    FROM pg_catalog.pg_class c WHERE c.oid = 'public.platform_schema_registry'::pg_catalog.regclass;
  SELECT r.rolsuper INTO registry_owner_super FROM pg_catalog.pg_roles r WHERE r.rolname = session_user;
  IF registry_owner IS NULL OR (session_user IS DISTINCT FROM registry_owner AND NOT COALESCE(registry_owner_super, false)) THEN
    RAISE EXCEPTION 'D02_C01 trusted provisioner required' USING ERRCODE = '42501';
  END IF;

  SELECT installation_id, application_id, environment, database_name, operator_role, runtime_role
    INTO installation FROM public.platform_schema_registry
   WHERE installation_id = p_installation_id FOR UPDATE;
  IF NOT FOUND OR installation.environment NOT IN ('test','development')
     OR installation.database_name <> current_database()
     OR installation.operator_role = installation.runtime_role THEN
    RAISE EXCEPTION 'D02_C01 installation scope invalid' USING ERRCODE = '42501';
  END IF;

  SELECT oid INTO operator_oid FROM pg_catalog.pg_roles
   WHERE rolname = installation.operator_role AND rolcanlogin
     AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication);
  SELECT oid INTO runtime_oid FROM pg_catalog.pg_roles
   WHERE rolname = installation.runtime_role
     AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication);
  IF operator_oid IS NULL OR runtime_oid IS NULL
     OR pg_catalog.has_schema_privilege(installation.operator_role, 'public', 'CREATE')
     OR pg_catalog.has_database_privilege(installation.operator_role, current_database(), 'CREATE')
     OR pg_catalog.has_database_privilege(installation.runtime_role, current_database(), 'CREATE') THEN
    RAISE EXCEPTION 'D02_C01 unsafe operator or runtime role' USING ERRCODE = '42501';
  END IF;

  -- The operator must have no membership path in either direction, and the
  -- runtime role cannot inherit/SET ROLE to any other role. RLS also binds
  -- access to session_user, so later accidental INHERIT/SET grants do not
  -- turn another login into this installation's operator.
  WITH RECURSIVE role_edges(member, granted_role) AS (
    SELECT m.member, m.roleid FROM pg_catalog.pg_auth_members m
    UNION
    SELECT e.member, m.roleid FROM role_edges e JOIN pg_catalog.pg_auth_members m ON m.member = e.granted_role
  )
  SELECT EXISTS (SELECT 1 FROM role_edges e
    WHERE (e.member = operator_oid AND e.granted_role <> operator_oid)
       OR (e.granted_role = operator_oid AND e.member <> operator_oid)
       OR e.member = runtime_oid)
    INTO membership_found;
  IF membership_found THEN
    RAISE EXCEPTION 'D02_C01 operator/runtime role membership is not permitted' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid IN ('public.platform_schema_backfill_operator_enrollments'::pg_catalog.regclass,
        'public.platform_schema_backfill_recovery_epochs'::pg_catalog.regclass,
        'public.platform_schema_backfill_operations'::pg_catalog.regclass,
        'public.platform_schema_backfill_progress'::pg_catalog.regclass)
        AND c.relowner IN (operator_oid, runtime_oid))
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datname = current_database()
        AND d.datdba IN (operator_oid, runtime_oid)) THEN
    RAISE EXCEPTION 'D02_C01 operator/runtime cannot own recovery control objects' USING ERRCODE = '42501';
  END IF;

  SELECT e.operator_role INTO existing_operator
    FROM public.platform_schema_backfill_operator_enrollments e
   WHERE e.installation_id = installation.installation_id;
  IF FOUND AND existing_operator <> installation.operator_role THEN
    RAISE EXCEPTION 'D02_C01 enrollment identity is immutable' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.platform_schema_backfill_operator_enrollments(installation_id, operator_role)
  VALUES (installation.installation_id, installation.operator_role)
  ON CONFLICT (installation_id) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
       WHERE e.installation_id = installation.installation_id AND e.operator_role = installation.operator_role) THEN
    RAISE EXCEPTION 'D02_C01 enrollment conflict' USING ERRCODE = '23514';
  END IF;

  -- Clean only these recovery tables. Do not broaden or mutate unrelated role
  -- grants. Column ACLs are revoked explicitly before the narrow grants below.
  FOREACH relation_name IN ARRAY ARRAY[
    'platform_schema_backfill_operator_enrollments',
    'platform_schema_backfill_recovery_epochs',
    'platform_schema_backfill_operations',
    'platform_schema_backfill_progress'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM %I', relation_name, installation.operator_role);
    EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM %I', relation_name, installation.runtime_role);
    FOR column_name IN
      SELECT a.attname FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = pg_catalog.to_regclass('public.' || relation_name)
        AND a.attnum > 0 AND NOT a.attisdropped
    LOOP
      EXECUTE pg_catalog.format('REVOKE ALL (%I) ON TABLE public.%I FROM %I', column_name, relation_name, installation.operator_role);
      EXECUTE pg_catalog.format('REVOKE ALL (%I) ON TABLE public.%I FROM %I', column_name, relation_name, installation.runtime_role);
    END LOOP;
  END LOOP;

  EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA public TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT SELECT ON public.platform_schema_backfill_operator_enrollments TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT SELECT ON public.platform_schema_backfill_recovery_epochs TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT INSERT (installation_id,epoch_id,proof_digest,updated_at,protocol_state,pending_operation_id,pending_repair_operation_id,pending_fresh_epoch,pending_proof_digest,pending_source_plan_digest,pending_repair_plan_digest,pending_repair_admission_digest,pending_approval_id,pending_transaction_id) ON public.platform_schema_backfill_recovery_epochs TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT UPDATE (epoch_id,proof_digest,updated_at,protocol_state,pending_operation_id,pending_repair_operation_id,pending_fresh_epoch,pending_proof_digest,pending_source_plan_digest,pending_repair_plan_digest,pending_repair_admission_digest,pending_approval_id,pending_transaction_id) ON public.platform_schema_backfill_recovery_epochs TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON public.platform_schema_backfill_operations TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT SELECT ON public.platform_schema_backfill_progress TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT INSERT (installation_id,source_operation_id,revision_digest,tenant_id,resource_id,column_name,target_value,row_ids,chunks,affected_total,complete,last_operation_id,updated_at) ON public.platform_schema_backfill_progress TO %I', installation.operator_role);
  EXECUTE pg_catalog.format('GRANT UPDATE (chunks,affected_total,complete,last_operation_id,updated_at) ON public.platform_schema_backfill_progress TO %I', installation.operator_role);
END $$;
REVOKE ALL ON FUNCTION public.platform_schema_enroll_backfill_operator_v1(text) FROM PUBLIC;

-- Recovery state remains fail-closed in this privileges-only slice. An
-- operator may prepare pending states only after a later supported writer is
-- installed; it cannot create an ACTIVE epoch or activate a FENCED epoch.
CREATE FUNCTION public.platform_schema_backfill_epoch_activation_guard_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  table_owner text;
  session_superuser boolean;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO table_owner
    FROM pg_catalog.pg_class c
   WHERE c.oid = 'public.platform_schema_backfill_recovery_epochs'::pg_catalog.regclass;
  IF TG_OP = 'INSERT' THEN
    IF NEW.protocol_state <> 'FENCED' OR NEW.pending_operation_id IS NOT NULL OR NEW.pending_repair_operation_id IS NOT NULL
       OR NEW.pending_fresh_epoch IS NOT NULL OR NEW.pending_proof_digest IS NOT NULL OR NEW.pending_source_plan_digest IS NOT NULL
       OR NEW.pending_repair_plan_digest IS NOT NULL OR NEW.pending_repair_admission_digest IS NOT NULL
       OR NEW.pending_approval_id IS NOT NULL OR NEW.pending_transaction_id IS NOT NULL THEN
      RAISE EXCEPTION 'D02_C01 initial recovery state must remain fenced' USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.protocol_state = 'FENCED' AND NEW.protocol_state = 'ACTIVE' THEN
    SELECT r.rolsuper INTO session_superuser FROM pg_catalog.pg_roles r WHERE r.rolname = session_user;
    IF session_user IS DISTINCT FROM table_owner AND NOT COALESCE(session_superuser, false) THEN
      RAISE EXCEPTION 'D02_C01 operator cannot activate recovery' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.platform_schema_backfill_epoch_activation_guard_v1() FROM PUBLIC;
CREATE TRIGGER platform_schema_backfill_epoch_activation_guard_v1
  BEFORE INSERT OR UPDATE ON public.platform_schema_backfill_recovery_epochs
  FOR EACH ROW EXECUTE FUNCTION public.platform_schema_backfill_epoch_activation_guard_v1();

CREATE FUNCTION public.platform_schema_backfill_registry_enrollment_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.platform_schema_enroll_backfill_operator_v1(NEW.installation_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.platform_schema_backfill_registry_enrollment_v1() FROM PUBLIC;
CREATE TRIGGER platform_schema_backfill_registry_enrollment_v1
  AFTER INSERT ON public.platform_schema_registry
  FOR EACH ROW EXECUTE FUNCTION public.platform_schema_backfill_registry_enrollment_v1();

CREATE FUNCTION public.platform_schema_backfill_registry_identity_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.operator_role IS DISTINCT FROM OLD.operator_role OR NEW.runtime_role IS DISTINCT FROM OLD.runtime_role)
     AND EXISTS (SELECT 1 FROM public.platform_schema_backfill_operator_enrollments e
       WHERE e.installation_id = OLD.installation_id) THEN
    RAISE EXCEPTION 'D02_C01 enrolled role identity is immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.platform_schema_backfill_registry_identity_guard_v1() FROM PUBLIC;
CREATE TRIGGER platform_schema_backfill_registry_identity_guard_v1
  BEFORE UPDATE OF operator_role, runtime_role ON public.platform_schema_registry
  FOR EACH ROW EXECUTE FUNCTION public.platform_schema_backfill_registry_identity_guard_v1();

-- Upgrade path: validate and enroll every existing registered installation.
-- Any invalid role aborts the migration transaction without partial grants.
DO $$
DECLARE installation record;
BEGIN
  FOR installation IN SELECT installation_id FROM public.platform_schema_registry ORDER BY installation_id LOOP
    PERFORM public.platform_schema_enroll_backfill_operator_v1(installation.installation_id);
  END LOOP;
END $$;
