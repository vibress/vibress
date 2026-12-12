-- Additive migration 0079: M04/M06 runtime durability, outbox lease/quarantine, workflow leases, and webhook DLQ.
-- M04/M06 durability, API idempotency / uncertain-COMMIT reconciliation,
-- installation-scoped RLS for inbox/workflow/DLQ, worker lease fencing,
-- poison-event quarantine, and tenant entitlement quota tracking.
-- Preserves 0061_legacy_cms_publication_identity.sql and 0065_platform_visual_and_cloud_persistence.sql byte-for-byte.

CREATE TABLE IF NOT EXISTS platform_api_idempotency_receipts (
  installation_id text NOT NULL,
  application_id text NOT NULL,
  tenant_id text NOT NULL,
  principal_id text NOT NULL,
  operation_id text NOT NULL,
  idempotency_key text NOT NULL,
  http_method text NOT NULL,
  route_path text NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  response_status integer NOT NULL CHECK (response_status BETWEEN 200 AND 599),
  response_body_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, application_id, tenant_id, principal_id, operation_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS platform_api_idempotency_created_idx
  ON platform_api_idempotency_receipts (created_at);

ALTER TABLE platform_api_idempotency_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_api_idempotency_receipts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_api_idempotency_receipts_scope ON platform_api_idempotency_receipts;
CREATE POLICY platform_api_idempotency_receipts_scope ON platform_api_idempotency_receipts
  USING (
    application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  )
  WITH CHECK (
    application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  );

DROP POLICY IF EXISTS platform_api_idempotency_receipts_strict_scope ON platform_api_idempotency_receipts;
CREATE POLICY platform_api_idempotency_receipts_strict_scope ON platform_api_idempotency_receipts
  AS RESTRICTIVE FOR ALL
  USING (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
    AND principal_id = NULLIF(current_setting('vibress.principal_id', true), '')
  )
  WITH CHECK (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
    AND principal_id = NULLIF(current_setting('vibress.principal_id', true), '')
  );

REVOKE ALL ON TABLE platform_api_idempotency_receipts FROM PUBLIC;

--> statement-breakpoint

ALTER TABLE platform_inbox_events
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'processed' CHECK (status IN ('processing', 'processed', 'dead_letter')),
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 0),
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS envelope_json jsonb,
  ADD COLUMN IF NOT EXISTS quarantined_at timestamptz;

DROP POLICY IF EXISTS platform_inbox_events_installation_scope ON platform_inbox_events;
CREATE POLICY platform_inbox_events_installation_scope ON platform_inbox_events
  AS RESTRICTIVE FOR ALL
  USING (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  )
  WITH CHECK (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  );

--> statement-breakpoint

ALTER TABLE platform_workflow_runs
  ADD COLUMN IF NOT EXISTS fence_epoch integer NOT NULL DEFAULT 1 CHECK (fence_epoch >= 1),
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 1);

DROP POLICY IF EXISTS platform_workflow_runs_installation_scope ON platform_workflow_runs;
CREATE POLICY platform_workflow_runs_installation_scope ON platform_workflow_runs
  AS RESTRICTIVE FOR ALL
  USING (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  )
  WITH CHECK (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  );

--> statement-breakpoint

CREATE TABLE IF NOT EXISTS platform_event_dead_letters (
  id text PRIMARY KEY,
  source_kind text NOT NULL CHECK (source_kind IN ('outbox', 'inbox', 'workflow', 'webhook')),
  installation_id text NOT NULL,
  application_id text NOT NULL,
  tenant_id text NOT NULL,
  event_id text NOT NULL,
  event_type text NOT NULL,
  schema_version integer NOT NULL,
  envelope_json jsonb NOT NULL,
  failure_code text NOT NULL,
  error_message text NOT NULL,
  attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  quarantined_at timestamptz NOT NULL DEFAULT now(),
  replayed_at timestamptz,
  replay_count integer NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
  replayed_by text,
  CONSTRAINT platform_event_dead_letters_scope_uq
    UNIQUE (source_kind, installation_id, application_id, tenant_id, event_id)
);

CREATE INDEX IF NOT EXISTS platform_event_dead_letters_quarantined_idx
  ON platform_event_dead_letters (installation_id, application_id, tenant_id, quarantined_at);

ALTER TABLE platform_event_dead_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_event_dead_letters FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_event_dead_letters_scope ON platform_event_dead_letters;
CREATE POLICY platform_event_dead_letters_scope ON platform_event_dead_letters
  USING (
    application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  )
  WITH CHECK (
    application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  );

DROP POLICY IF EXISTS platform_event_dead_letters_installation_scope ON platform_event_dead_letters;
CREATE POLICY platform_event_dead_letters_installation_scope ON platform_event_dead_letters
  AS RESTRICTIVE FOR ALL
  USING (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  )
  WITH CHECK (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  );

REVOKE ALL ON TABLE platform_event_dead_letters FROM PUBLIC;

--> statement-breakpoint

ALTER TABLE outbox_events
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS fence_epoch integer,
  ADD COLUMN IF NOT EXISTS quarantined_at timestamptz,
  ADD COLUMN IF NOT EXISTS poison_reason text;

--> statement-breakpoint

CREATE TABLE IF NOT EXISTS platform_tenant_entitlements (
  installation_id text NOT NULL,
  application_id text NOT NULL,
  tenant_id text NOT NULL,
  metric text NOT NULL,
  limit_value integer NOT NULL CHECK (limit_value >= 0),
  used_value integer NOT NULL DEFAULT 0 CHECK (used_value >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, application_id, tenant_id, metric)
);

ALTER TABLE platform_tenant_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_tenant_entitlements FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_tenant_entitlements_scope ON platform_tenant_entitlements;
CREATE POLICY platform_tenant_entitlements_scope ON platform_tenant_entitlements
  USING (
    application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  )
  WITH CHECK (
    application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  );

DROP POLICY IF EXISTS platform_tenant_entitlements_installation_scope ON platform_tenant_entitlements;
CREATE POLICY platform_tenant_entitlements_installation_scope ON platform_tenant_entitlements
  AS RESTRICTIVE FOR ALL
  USING (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  )
  WITH CHECK (
    installation_id = NULLIF(current_setting('vibress.installation_id', true), '')
    AND application_id = NULLIF(current_setting('vibress.application_id', true), '')
    AND tenant_id = NULLIF(current_setting('vibress.tenant_id', true), '')
  );

REVOKE ALL ON TABLE platform_tenant_entitlements FROM PUBLIC;
