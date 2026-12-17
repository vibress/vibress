-- Explicit, owner-provisioned OIDC identity links. No automatic email/username
-- matching and no runtime grants; production activation is a separate decision.
CREATE TABLE public.platform_principal_oidc_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 9 AND 2048 AND position('://' IN issuer) > 1),
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 512),
  principal_id text NOT NULL CHECK (principal_id ~ '^[a-z][a-z0-9_-]{1,62}$' AND principal_id <> 'pub_default'),
  authorization_reference text NOT NULL CHECK (length(btrim(authorization_reference)) BETWEEN 1 AND 256),
  linked_by_login text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_by_login text,
  revoked_at timestamptz,
  CHECK ((revoked_at IS NULL AND revoked_by_login IS NULL) OR (revoked_at IS NOT NULL AND revoked_by_login IS NOT NULL))
);
CREATE UNIQUE INDEX platform_principal_oidc_identity_active_idx
  ON public.platform_principal_oidc_identities(issuer, subject) WHERE revoked_at IS NULL;
CREATE INDEX platform_principal_oidc_identity_principal_idx
  ON public.platform_principal_oidc_identities(principal_id);

CREATE TABLE public.platform_principal_oidc_identity_audit (
  identity_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('LINKED','REVOKED')),
  issuer text NOT NULL,
  subject text NOT NULL,
  principal_id text NOT NULL,
  actor_login text NOT NULL,
  authorization_reference text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (identity_id, event)
);

CREATE FUNCTION public.platform_principal_oidc_identity_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'OIDC identity links are revoked, never deleted' USING ERRCODE = '42501';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.linked_by_login IS NOT NULL OR NEW.revoked_by_login IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'OIDC identity link provenance is database-generated' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.platform_memberships WHERE principal_id = NEW.principal_id
      UNION ALL
      SELECT 1 FROM public.platform_schema_trusted_actors WHERE principal_id = NEW.principal_id
    ) THEN
      RAISE EXCEPTION 'OIDC identity must link to an existing platform principal' USING ERRCODE = '42501';
    END IF;
    NEW.linked_by_login := session_user;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by_login IS NOT NULL
       OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by_login') <> (to_jsonb(OLD) - 'revoked_at' - 'revoked_by_login') THEN
      RAISE EXCEPTION 'OIDC identity links are immutable except one-way revocation' USING ERRCODE = '42501';
    END IF;
    NEW.revoked_at := clock_timestamp();
    NEW.revoked_by_login := session_user;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'unsupported OIDC identity link mutation' USING ERRCODE = '42501';
END $$;

CREATE FUNCTION public.platform_principal_oidc_identity_audit_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.platform_principal_oidc_identity_audit
    (identity_id,event,issuer,subject,principal_id,actor_login,authorization_reference)
  VALUES (NEW.id, CASE WHEN TG_OP='INSERT' THEN 'LINKED' ELSE 'REVOKED' END,
    NEW.issuer,NEW.subject,NEW.principal_id,
    CASE WHEN TG_OP='INSERT' THEN NEW.linked_by_login ELSE NEW.revoked_by_login END,
    NEW.authorization_reference);
  RETURN NEW;
END $$;

CREATE FUNCTION public.platform_principal_oidc_identity_audit_immutable_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'OIDC identity audit is append-only' USING ERRCODE = '42501';
END $$;

CREATE TRIGGER platform_principal_oidc_identity_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.platform_principal_oidc_identities
  FOR EACH ROW EXECUTE FUNCTION public.platform_principal_oidc_identity_guard_v1();
CREATE TRIGGER platform_principal_oidc_identity_audit_write
  AFTER INSERT OR UPDATE OF revoked_at ON public.platform_principal_oidc_identities
  FOR EACH ROW EXECUTE FUNCTION public.platform_principal_oidc_identity_audit_v1();
CREATE TRIGGER platform_principal_oidc_identity_audit_immutable
  BEFORE UPDATE OR DELETE ON public.platform_principal_oidc_identity_audit
  FOR EACH ROW EXECUTE FUNCTION public.platform_principal_oidc_identity_audit_immutable_v1();

REVOKE ALL ON public.platform_principal_oidc_identities, public.platform_principal_oidc_identity_audit FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_principal_oidc_identity_guard_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_principal_oidc_identity_audit_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_principal_oidc_identity_audit_immutable_v1() FROM PUBLIC;
