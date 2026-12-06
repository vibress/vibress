-- M05-E01: explicit operator-owned installation binding and durable current
-- release reconciliation for Unified Manifest v2. Legacy plugin rows are not
-- migrated or assigned an installation.
CREATE TABLE public.plugin_unified_module_installations (
  plugin_id text PRIMARY KEY REFERENCES public.plugins(id) ON DELETE RESTRICT,
  installation_id text NOT NULL,
  application_id text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  authorization_reference text NOT NULL CHECK (length(btrim(authorization_reference)) BETWEEN 1 AND 256),
  enrolled_by text NOT NULL,
  enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_by text,
  revoked_at timestamptz,
  CONSTRAINT plugin_unified_module_installation_owner_uq
    UNIQUE (plugin_id,installation_id,application_id),
  CONSTRAINT plugin_unified_module_installation_scope_fk
    FOREIGN KEY (installation_id,application_id)
    REFERENCES public.platform_installations(id,application_id) ON DELETE RESTRICT,
  CONSTRAINT plugin_unified_module_installation_state_ck
    CHECK ((state = 'active' AND revoked_by IS NULL AND revoked_at IS NULL)
        OR (state = 'revoked' AND revoked_by IS NOT NULL AND revoked_at IS NOT NULL))
);

CREATE TABLE public.plugin_unified_module_release_state (
  plugin_id text PRIMARY KEY,
  installation_id text NOT NULL,
  application_id text NOT NULL,
  approval_revision bigint NOT NULL CHECK (approval_revision > 0),
  state text NOT NULL CHECK (state IN ('approved','revoked')),
  release_id text NOT NULL,
  module_id text NOT NULL,
  module_version text NOT NULL,
  canonical_manifest text NOT NULL,
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  signed_lockfile_sha256 text NOT NULL CHECK (signed_lockfile_sha256 ~ '^[a-f0-9]{64}$'),
  signer_sha256 text NOT NULL CHECK (signer_sha256 ~ '^[a-f0-9]{64}$'),
  approval_id text NOT NULL,
  compatibility_evidence jsonb NOT NULL,
  reconciled_at timestamptz NOT NULL,
  reconciliation_sha256 text NOT NULL CHECK (reconciliation_sha256 ~ '^[a-f0-9]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT plugin_unified_module_release_owner_fk
    FOREIGN KEY (plugin_id,installation_id,application_id)
    REFERENCES public.plugin_unified_module_installations(plugin_id,installation_id,application_id)
    ON DELETE RESTRICT,
  CONSTRAINT plugin_unified_module_release_manifest_ck
    CHECK (length(canonical_manifest) BETWEEN 2 AND 65536),
  CONSTRAINT plugin_unified_module_release_identity_ck
    CHECK (length(release_id) BETWEEN 1 AND 512 AND length(module_id) BETWEEN 1 AND 128
       AND length(module_version) BETWEEN 1 AND 128 AND length(approval_id) BETWEEN 1 AND 512)
);

CREATE TABLE public.plugin_unified_module_release_audit (
  plugin_id text NOT NULL,
  approval_revision bigint NOT NULL,
  installation_id text NOT NULL,
  application_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('approved','revoked')),
  release_id text NOT NULL,
  manifest_sha256 text NOT NULL,
  artifact_sha256 text NOT NULL,
  signed_lockfile_sha256 text NOT NULL,
  signer_sha256 text NOT NULL,
  approval_id text NOT NULL,
  reconciliation_sha256 text NOT NULL,
  actor text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (plugin_id,approval_revision),
  CONSTRAINT plugin_unified_module_release_audit_owner_fk
    FOREIGN KEY (plugin_id,installation_id,application_id)
    REFERENCES public.plugin_unified_module_installations(plugin_id,installation_id,application_id)
    ON DELETE RESTRICT
);

CREATE FUNCTION public.plugin_unified_module_installation_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'unified module installation bindings are revoked, never deleted' USING ERRCODE = '42501';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.enrolled_by IS NOT NULL OR NEW.revoked_by IS NOT NULL OR NEW.revoked_at IS NOT NULL OR NEW.state <> 'active' THEN
      RAISE EXCEPTION 'unified module enrollment provenance is database-generated' USING ERRCODE = '42501';
    END IF;
    NEW.enrolled_by := session_user;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.state <> 'active' OR NEW.state <> 'revoked'
       OR NEW.revoked_by IS NOT NULL OR NEW.revoked_at IS NOT NULL
       OR (to_jsonb(NEW) - 'state' - 'revoked_by' - 'revoked_at') <> (to_jsonb(OLD) - 'state' - 'revoked_by' - 'revoked_at') THEN
      RAISE EXCEPTION 'unified module binding is immutable except one-way revocation' USING ERRCODE = '42501';
    END IF;
    NEW.revoked_by := session_user;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'unsupported unified module binding mutation' USING ERRCODE = '42501';
END $$;

CREATE FUNCTION public.plugin_unified_module_release_state_guard_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'unified module release state is durable and cannot be deleted' USING ERRCODE = '42501';
  END IF;
  IF NEW.approval_revision <> OLD.approval_revision + 1
     OR NEW.plugin_id <> OLD.plugin_id
     OR NEW.installation_id <> OLD.installation_id
     OR NEW.application_id <> OLD.application_id THEN
    RAISE EXCEPTION 'unified module approval revision or owner is invalid' USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.plugin_unified_module_release_audit_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.plugin_unified_module_release_audit
    (plugin_id,approval_revision,installation_id,application_id,state,release_id,
     manifest_sha256,artifact_sha256,signed_lockfile_sha256,signer_sha256,
     approval_id,reconciliation_sha256,actor)
  VALUES (NEW.plugin_id,NEW.approval_revision,NEW.installation_id,NEW.application_id,
    NEW.state,NEW.release_id,NEW.manifest_sha256,NEW.artifact_sha256,
    NEW.signed_lockfile_sha256,NEW.signer_sha256,NEW.approval_id,
    NEW.reconciliation_sha256,session_user);
  RETURN NEW;
END $$;

CREATE FUNCTION public.plugin_unified_module_release_audit_immutable_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'unified module release audit is append-only' USING ERRCODE = '42501';
END $$;

CREATE TRIGGER plugin_unified_module_installation_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.plugin_unified_module_installations
  FOR EACH ROW EXECUTE FUNCTION public.plugin_unified_module_installation_guard_v1();
CREATE TRIGGER plugin_unified_module_release_audit_write
  AFTER INSERT OR UPDATE ON public.plugin_unified_module_release_state
  FOR EACH ROW EXECUTE FUNCTION public.plugin_unified_module_release_audit_v1();
CREATE TRIGGER plugin_unified_module_release_state_guard
  BEFORE UPDATE OR DELETE ON public.plugin_unified_module_release_state
  FOR EACH ROW EXECUTE FUNCTION public.plugin_unified_module_release_state_guard_v1();
CREATE TRIGGER plugin_unified_module_release_audit_immutable
  BEFORE UPDATE OR DELETE ON public.plugin_unified_module_release_audit
  FOR EACH ROW EXECUTE FUNCTION public.plugin_unified_module_release_audit_immutable_v1();

REVOKE ALL ON public.plugin_unified_module_installations,
  public.plugin_unified_module_release_state,
  public.plugin_unified_module_release_audit FROM PUBLIC;
REVOKE ALL ON FUNCTION public.plugin_unified_module_installation_guard_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.plugin_unified_module_release_state_guard_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.plugin_unified_module_release_audit_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.plugin_unified_module_release_audit_immutable_v1() FROM PUBLIC;
