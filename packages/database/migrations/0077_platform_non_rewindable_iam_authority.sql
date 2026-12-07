-- 0077: Non-rewindable IAM membership versioning/revocation/audit and exact
-- OIDC-bound operation approval persistence (D-01 / D-02 / D02-C02).
-- Preserves 0061, 0065, and 0071 non-owner runtime/worker revocations.

ALTER TABLE public.platform_memberships
  ADD COLUMN IF NOT EXISTS membership_version bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz,
  ADD COLUMN IF NOT EXISTS revoked_by_login text,
  ADD COLUMN IF NOT EXISTS authority_epoch bigint NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'platform_memberships_revoked_pair_check'
       AND conrelid = 'public.platform_memberships'::regclass
  ) THEN
    ALTER TABLE public.platform_memberships
      ADD CONSTRAINT platform_memberships_revoked_pair_check
      CHECK (
        (revoked_at IS NULL AND revoked_by_login IS NULL)
        OR (revoked_at IS NOT NULL AND revoked_by_login IS NOT NULL)
      );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.platform_membership_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id text NOT NULL,
  tenant_id text NOT NULL,
  principal_id text NOT NULL,
  event text NOT NULL CHECK (event IN ('UPSERTED', 'REVOKED', 'DELETED')),
  membership_version bigint NOT NULL,
  authority_epoch bigint NOT NULL,
  active boolean NOT NULL,
  roles text[] NOT NULL,
  permissions text[] NOT NULL,
  actor_login text NOT NULL DEFAULT session_user,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS platform_membership_events_lookup_idx
  ON public.platform_membership_events (application_id, tenant_id, principal_id, recorded_at DESC);

CREATE OR REPLACE FUNCTION public.platform_membership_events_immutable_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'platform_membership_events is append-only' USING ERRCODE = '42501';
END
$$;

DROP TRIGGER IF EXISTS platform_membership_events_immutable_trigger ON public.platform_membership_events;
CREATE TRIGGER platform_membership_events_immutable_trigger
  BEFORE UPDATE OR DELETE ON public.platform_membership_events
  FOR EACH ROW
  EXECUTE FUNCTION public.platform_membership_events_immutable_v1();

CREATE OR REPLACE FUNCTION public.platform_memberships_version_guard_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.membership_version := GREATEST(COALESCE(NEW.membership_version, 1), 1);
    NEW.authority_epoch := GREATEST(COALESCE(NEW.authority_epoch, 1), 1);
    NEW.updated_at := clock_timestamp();
    IF NEW.active = false THEN
      NEW.revoked_at := COALESCE(NEW.revoked_at, clock_timestamp());
      NEW.revoked_by_login := COALESCE(NEW.revoked_by_login, session_user);
    ELSE
      NEW.revoked_at := NULL;
      NEW.revoked_by_login := NULL;
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.membership_version := GREATEST(OLD.membership_version + 1, COALESCE(NEW.membership_version, 1));
    NEW.authority_epoch := GREATEST(OLD.authority_epoch, COALESCE(NEW.authority_epoch, 1));
    NEW.updated_at := clock_timestamp();
    IF NEW.active = false THEN
      NEW.revoked_at := COALESCE(OLD.revoked_at, clock_timestamp());
      NEW.revoked_by_login := COALESCE(OLD.revoked_by_login, session_user);
    ELSE
      NEW.revoked_at := NULL;
      NEW.revoked_by_login := NULL;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS platform_memberships_version_guard_trigger ON public.platform_memberships;
CREATE TRIGGER platform_memberships_version_guard_trigger
  BEFORE INSERT OR UPDATE ON public.platform_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.platform_memberships_version_guard_v1();

CREATE OR REPLACE FUNCTION public.platform_memberships_audit_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.platform_membership_events (
      application_id, tenant_id, principal_id, event,
      membership_version, authority_epoch, active, roles, permissions, actor_login
    ) VALUES (
      OLD.application_id, OLD.tenant_id, OLD.principal_id, 'DELETED',
      OLD.membership_version, OLD.authority_epoch, false, OLD.roles, OLD.permissions, session_user
    );
    RETURN OLD;
  ELSE
    INSERT INTO public.platform_membership_events (
      application_id, tenant_id, principal_id, event,
      membership_version, authority_epoch, active, roles, permissions, actor_login
    ) VALUES (
      NEW.application_id, NEW.tenant_id, NEW.principal_id,
      CASE WHEN NEW.active THEN 'UPSERTED' ELSE 'REVOKED' END,
      NEW.membership_version, NEW.authority_epoch, NEW.active, NEW.roles, NEW.permissions, session_user
    );
    RETURN NEW;
  END IF;
END
$$;

DROP TRIGGER IF EXISTS platform_memberships_audit_trigger ON public.platform_memberships;
CREATE TRIGGER platform_memberships_audit_trigger
  AFTER INSERT OR UPDATE OR DELETE ON public.platform_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.platform_memberships_audit_v1();

CREATE TABLE IF NOT EXISTS public.platform_oidc_operation_approvals (
  approval_id uuid PRIMARY KEY,
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 9 AND 2048 AND position('://' IN issuer) > 1),
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 512),
  principal_id text NOT NULL CHECK (principal_id ~ '^[a-z][a-z0-9_-]{1,62}$' AND principal_id <> 'pub_default'),
  token_digest text NOT NULL CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  application_id text NOT NULL,
  installation_id text NOT NULL,
  tenant_id text,
  operation_id text NOT NULL,
  operation_kind text NOT NULL CHECK (operation_kind IN ('BACKFILL', 'RECOVERY_REPAIR', 'SCHEMA_MIGRATION', 'IAM_MUTATION')),
  plan_digest text NOT NULL CHECK (plan_digest ~ '^[0-9a-f]{64}$'),
  target_digest text NOT NULL CHECK (target_digest ~ '^[0-9a-f]{64}$'),
  authority_epoch bigint NOT NULL CHECK (authority_epoch >= 1),
  ledger_head text NOT NULL CHECK (length(btrim(ledger_head)) >= 1),
  approval_digest text NOT NULL CHECK (approval_digest ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('ISSUED', 'CONSUMED', 'REVOKED')),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  recorded_by_login text NOT NULL DEFAULT session_user,
  CHECK (expires_at > issued_at)
);

CREATE INDEX IF NOT EXISTS platform_oidc_operation_approvals_lookup_idx
  ON public.platform_oidc_operation_approvals (application_id, installation_id, operation_id, status);

REVOKE ALL ON TABLE public.platform_membership_events FROM PUBLIC;
REVOKE ALL ON TABLE public.platform_oidc_operation_approvals FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_membership_events_immutable_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_memberships_version_guard_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_memberships_audit_v1() FROM PUBLIC;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY[
    'vibress_app',
    'vibress_worker',
    'vibress_m02a_runtime',
    'vibress_platform_verifier'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.platform_membership_events FROM %I', r);
      EXECUTE format('REVOKE ALL ON TABLE public.platform_oidc_operation_approvals FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vibress_platform_membership_reader') THEN
    EXECUTE 'GRANT SELECT (application_id, tenant_id, principal_id, active, roles, permissions, membership_version, authority_epoch) ON TABLE public.platform_memberships TO vibress_platform_membership_reader';
  END IF;
END $$;
