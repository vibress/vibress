-- Additive D-02 operator evidence for bounded, tenant-scoped BACKFILL and
-- authenticated forward repair. No runtime grants or public SQL entrypoint.
-- An installation must be explicitly enrolled in the external recovery
-- authority before this operator can run; missing rows fail closed.
CREATE TABLE public.platform_schema_backfill_recovery_epochs (
  installation_id text PRIMARY KEY
    REFERENCES public.platform_schema_registry(installation_id) ON DELETE RESTRICT,
  epoch_id uuid NOT NULL,
  proof_digest text NOT NULL CHECK (proof_digest ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.platform_schema_backfill_operations (
  installation_id text NOT NULL
    REFERENCES public.platform_schema_registry(installation_id) ON DELETE RESTRICT,
  operation_id uuid NOT NULL,
  source_operation_id uuid,
  kind text NOT NULL CHECK (kind IN ('BACKFILL', 'RECOVERY_REPAIR')),
  plan_digest text NOT NULL CHECK (plan_digest ~ '^[0-9a-f]{64}$'),
  approval_id uuid NOT NULL,
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  physical_digest text NOT NULL CHECK (physical_digest ~ '^[0-9a-f]{64}$'),
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[a-z][a-z0-9_-]{1,62}$' AND tenant_id <> 'pub_default'),
  resource_id text NOT NULL CHECK (resource_id ~ '^[a-z][a-z0-9_]{0,62}$'),
  column_name text NOT NULL CHECK (column_name ~ '^[a-z][a-z0-9_]{0,62}$'),
  target_value text NOT NULL CHECK (octet_length(target_value) <= 4096),
  row_ids uuid[] NOT NULL CHECK (cardinality(row_ids) BETWEEN 1 AND 100),
  before_rows_digest text NOT NULL CHECK (before_rows_digest ~ '^[0-9a-f]{64}$'),
  expected_rows_digest text NOT NULL CHECK (expected_rows_digest ~ '^[0-9a-f]{64}$'),
  unchanged_data_digest text NOT NULL CHECK (unchanged_data_digest ~ '^[0-9a-f]{64}$'),
  receipt_digest text NOT NULL CHECK (receipt_digest ~ '^[0-9a-f]{64}$'),
  progress_digest text NOT NULL CHECK (progress_digest ~ '^[0-9a-f]{64}$'),
  recovery_proof_digest text CHECK (recovery_proof_digest IS NULL OR recovery_proof_digest ~ '^[0-9a-f]{64}$'),
  previous_epoch uuid NOT NULL,
  fresh_epoch uuid,
  transaction_id xid8 NOT NULL,
  external_ledger_id uuid NOT NULL,
  external_ledger_sequence bigint NOT NULL CHECK (external_ledger_sequence > 0),
  external_ledger_head text NOT NULL CHECK (external_ledger_head ~ '^[0-9a-f]{64}$'),
  commit_lsn pg_lsn NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (installation_id, operation_id),
  FOREIGN KEY (installation_id, source_operation_id)
    REFERENCES public.platform_schema_backfill_operations(installation_id, operation_id) ON DELETE RESTRICT,
  CHECK ((kind = 'BACKFILL' AND source_operation_id IS NULL AND recovery_proof_digest IS NULL AND fresh_epoch IS NULL)
      OR (kind = 'RECOVERY_REPAIR' AND source_operation_id IS NOT NULL AND recovery_proof_digest IS NOT NULL AND fresh_epoch IS NOT NULL AND fresh_epoch <> previous_epoch)),
  CHECK (array_position(row_ids, NULL) IS NULL)
);
CREATE UNIQUE INDEX platform_schema_backfill_one_repair_per_source
  ON public.platform_schema_backfill_operations(installation_id, source_operation_id)
  WHERE kind = 'RECOVERY_REPAIR';
CREATE INDEX platform_schema_backfill_operations_source_idx
  ON public.platform_schema_backfill_operations(installation_id, source_operation_id, committed_at);

CREATE TABLE public.platform_schema_backfill_progress (
  installation_id text NOT NULL,
  source_operation_id uuid NOT NULL,
  revision_digest text NOT NULL CHECK (revision_digest ~ '^[0-9a-f]{64}$'),
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[a-z][a-z0-9_-]{1,62}$' AND tenant_id <> 'pub_default'),
  resource_id text NOT NULL CHECK (resource_id ~ '^[a-z][a-z0-9_]{0,62}$'),
  column_name text NOT NULL CHECK (column_name ~ '^[a-z][a-z0-9_]{0,62}$'),
  target_value text NOT NULL CHECK (octet_length(target_value) <= 4096),
  row_ids uuid[] NOT NULL CHECK (cardinality(row_ids) BETWEEN 1 AND 100),
  chunks integer NOT NULL DEFAULT 0 CHECK (chunks BETWEEN 0 AND 1),
  affected_total integer NOT NULL DEFAULT 0 CHECK (affected_total BETWEEN 0 AND 100),
  complete boolean NOT NULL DEFAULT false,
  last_operation_id uuid,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (installation_id, source_operation_id),
  FOREIGN KEY (installation_id, source_operation_id)
    REFERENCES public.platform_schema_backfill_operations(installation_id, operation_id) ON DELETE RESTRICT,
  FOREIGN KEY (installation_id, last_operation_id)
    REFERENCES public.platform_schema_backfill_operations(installation_id, operation_id) ON DELETE RESTRICT,
  CHECK (array_position(row_ids, NULL) IS NULL),
  CHECK ((chunks = 0 AND affected_total = 0 AND NOT complete AND last_operation_id IS NULL)
      OR (chunks = 1 AND affected_total BETWEEN 1 AND cardinality(row_ids) AND complete AND last_operation_id IS NOT NULL))
);

CREATE FUNCTION public.platform_schema_backfill_operation_immutable_v1()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'M03_BACKFILL_OPERATION_IMMUTABLE' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER platform_schema_backfill_operations_immutable_v1
  BEFORE UPDATE OR DELETE ON public.platform_schema_backfill_operations
  FOR EACH ROW EXECUTE FUNCTION public.platform_schema_backfill_operation_immutable_v1();

CREATE FUNCTION public.platform_schema_backfill_progress_guard_v1()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.complete
     OR (to_jsonb(NEW) - 'chunks' - 'affected_total' - 'complete' - 'last_operation_id' - 'updated_at')
        <> (to_jsonb(OLD) - 'chunks' - 'affected_total' - 'complete' - 'last_operation_id' - 'updated_at')
     OR NEW.chunks < OLD.chunks OR NEW.affected_total < OLD.affected_total
     OR NEW.chunks > 1 OR NEW.affected_total > cardinality(NEW.row_ids)
     OR (NEW.complete AND (NEW.chunks <> 1 OR NEW.affected_total < 1 OR NEW.last_operation_id IS NULL))
     OR (NOT NEW.complete AND (NEW.chunks <> 0 OR NEW.affected_total <> 0 OR NEW.last_operation_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'M03_BACKFILL_PROGRESS_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER platform_schema_backfill_progress_guard_v1
  BEFORE UPDATE OR DELETE ON public.platform_schema_backfill_progress
  FOR EACH ROW EXECUTE FUNCTION public.platform_schema_backfill_progress_guard_v1();

REVOKE ALL ON public.platform_schema_backfill_recovery_epochs,
  public.platform_schema_backfill_operations, public.platform_schema_backfill_progress FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_schema_backfill_operation_immutable_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_schema_backfill_progress_guard_v1() FROM PUBLIC;
