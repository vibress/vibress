-- M05-E01: Durable rolling mixed-binary rollout windows for zero-downtime API/worker upgrades.

CREATE TABLE public.platform_deployment_rollout_windows (
  id text PRIMARY KEY,
  application_id text NOT NULL,
  installation_id text NOT NULL,
  environment text NOT NULL,
  from_artifact_digest text NOT NULL CHECK (from_artifact_digest ~ '^[a-f0-9]{64}$'),
  to_artifact_digest text NOT NULL CHECK (to_artifact_digest ~ '^[a-f0-9]{64}$'),
  from_lockfile_sha256 text NOT NULL CHECK (from_lockfile_sha256 ~ '^[a-f0-9]{64}$'),
  to_lockfile_sha256 text NOT NULL CHECK (to_lockfile_sha256 ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'rolling' CHECK (state IN ('rolling', 'completed', 'aborted')),
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  closed_by text,
  closed_at timestamptz,
  CONSTRAINT platform_deployment_rollout_window_scope_fk
    FOREIGN KEY (installation_id, application_id)
    REFERENCES public.platform_installations (id, application_id)
    ON DELETE RESTRICT,
  CONSTRAINT platform_deployment_rollout_window_expiry_ck
    CHECK (expires_at > started_at)
);

CREATE UNIQUE INDEX platform_deployment_rollout_window_active_uq
  ON public.platform_deployment_rollout_windows (installation_id, application_id, environment)
  WHERE state = 'rolling';

CREATE FUNCTION public.platform_deployment_rollout_window_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'deployment rollout window is durable and cannot be deleted' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id
       OR NEW.application_id <> OLD.application_id
       OR NEW.installation_id <> OLD.installation_id
       OR NEW.environment <> OLD.environment
       OR NEW.from_artifact_digest <> OLD.from_artifact_digest
       OR NEW.to_artifact_digest <> OLD.to_artifact_digest
       OR NEW.from_lockfile_sha256 <> OLD.from_lockfile_sha256
       OR NEW.to_lockfile_sha256 <> OLD.to_lockfile_sha256
       OR NEW.started_by <> OLD.started_by
       OR NEW.started_at <> OLD.started_at THEN
      RAISE EXCEPTION 'deployment rollout window identity is immutable' USING ERRCODE = '42501';
    END IF;
    IF OLD.state <> 'rolling' THEN
      RAISE EXCEPTION 'closed deployment rollout window cannot transition' USING ERRCODE = '40001';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER platform_deployment_rollout_window_guard
  BEFORE UPDATE OR DELETE ON public.platform_deployment_rollout_windows
  FOR EACH ROW EXECUTE FUNCTION public.platform_deployment_rollout_window_guard_v1();

REVOKE ALL ON public.platform_deployment_rollout_windows FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_deployment_rollout_window_guard_v1() FROM PUBLIC;
