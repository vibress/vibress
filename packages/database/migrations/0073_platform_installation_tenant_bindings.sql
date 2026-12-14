-- Explicit installation-to-tenant scope; no tenant is implicitly in scope.
-- Owner-provisioned only. Existing installations receive no bindings by default.
CREATE TABLE public.platform_installation_tenant_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id text NOT NULL,
  application_id text NOT NULL,
  tenant_id text NOT NULL,
  authorization_reference text NOT NULL CHECK (length(btrim(authorization_reference)) BETWEEN 1 AND 256),
  linked_by_login text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_by_login text,
  revoked_at timestamptz,
  FOREIGN KEY (installation_id,application_id)
    REFERENCES public.platform_installations(id,application_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,application_id)
    REFERENCES public.platform_tenants(id,application_id) ON DELETE RESTRICT,
  CHECK ((revoked_at IS NULL AND revoked_by_login IS NULL) OR (revoked_at IS NOT NULL AND revoked_by_login IS NOT NULL))
);
CREATE UNIQUE INDEX platform_installation_tenant_binding_active_idx
  ON public.platform_installation_tenant_bindings(installation_id,application_id,tenant_id) WHERE revoked_at IS NULL;
CREATE INDEX platform_installation_tenant_binding_tenant_idx
  ON public.platform_installation_tenant_bindings(application_id,tenant_id);

CREATE TABLE public.platform_installation_tenant_binding_audit (
  binding_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('BOUND','REVOKED')),
  installation_id text NOT NULL,
  application_id text NOT NULL,
  tenant_id text NOT NULL,
  actor_login text NOT NULL,
  authorization_reference text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (binding_id,event)
);

CREATE FUNCTION public.platform_installation_tenant_binding_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'installation tenant bindings are revoked, never deleted' USING ERRCODE = '42501';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.linked_by_login IS NOT NULL OR NEW.revoked_by_login IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'installation binding provenance is database-generated' USING ERRCODE = '42501';
    END IF;
    NEW.linked_by_login := session_user;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by_login IS NOT NULL
       OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by_login') <> (to_jsonb(OLD) - 'revoked_at' - 'revoked_by_login') THEN
      RAISE EXCEPTION 'installation tenant bindings are immutable except one-way revocation' USING ERRCODE = '42501';
    END IF;
    NEW.revoked_at := clock_timestamp();
    NEW.revoked_by_login := session_user;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'unsupported installation binding mutation' USING ERRCODE = '42501';
END $$;

CREATE FUNCTION public.platform_installation_tenant_binding_audit_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.platform_installation_tenant_binding_audit
    (binding_id,event,installation_id,application_id,tenant_id,actor_login,authorization_reference)
  VALUES (NEW.id, CASE WHEN TG_OP='INSERT' THEN 'BOUND' ELSE 'REVOKED' END,
    NEW.installation_id,NEW.application_id,NEW.tenant_id,
    CASE WHEN TG_OP='INSERT' THEN NEW.linked_by_login ELSE NEW.revoked_by_login END,
    NEW.authorization_reference);
  RETURN NEW;
END $$;

CREATE FUNCTION public.platform_installation_tenant_binding_audit_immutable_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'installation binding audit is append-only' USING ERRCODE = '42501';
END $$;

CREATE TRIGGER platform_installation_tenant_binding_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.platform_installation_tenant_bindings
  FOR EACH ROW EXECUTE FUNCTION public.platform_installation_tenant_binding_guard_v1();
CREATE TRIGGER platform_installation_tenant_binding_audit_write
  AFTER INSERT OR UPDATE OF revoked_at ON public.platform_installation_tenant_bindings
  FOR EACH ROW EXECUTE FUNCTION public.platform_installation_tenant_binding_audit_v1();
CREATE TRIGGER platform_installation_tenant_binding_audit_immutable
  BEFORE UPDATE OR DELETE ON public.platform_installation_tenant_binding_audit
  FOR EACH ROW EXECUTE FUNCTION public.platform_installation_tenant_binding_audit_immutable_v1();

REVOKE ALL ON public.platform_installation_tenant_bindings, public.platform_installation_tenant_binding_audit FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_installation_tenant_binding_guard_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_installation_tenant_binding_audit_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_installation_tenant_binding_audit_immutable_v1() FROM PUBLIC;
