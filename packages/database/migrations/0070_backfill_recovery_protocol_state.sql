-- Extend the unmerged 0069 D-02 tables without rewriting migration history.
-- Epoch rows begin FENCED: external-authority enrollment is explicit and is
-- never inferred from the restored database or a generated UUID.
ALTER TABLE public.platform_schema_backfill_recovery_epochs
  ADD COLUMN protocol_state text NOT NULL DEFAULT 'FENCED'
    CHECK (protocol_state IN ('ACTIVE','RECOVERY_PENDING','REPAIR_PREPARED','COMMIT_RECONCILIATION','FENCED')),
  ADD COLUMN pending_operation_id uuid,
  ADD COLUMN pending_repair_operation_id uuid,
  ADD COLUMN pending_fresh_epoch uuid,
  ADD COLUMN pending_proof_digest text,
  ADD COLUMN pending_source_plan_digest text,
  ADD COLUMN pending_repair_plan_digest text,
  ADD COLUMN pending_repair_admission_digest text,
  ADD COLUMN pending_approval_id uuid,
  ADD COLUMN pending_transaction_id xid8;

ALTER TABLE public.platform_schema_backfill_recovery_epochs
  ADD CONSTRAINT platform_schema_backfill_epoch_pending_shape CHECK (
    (protocol_state = 'ACTIVE' AND pending_operation_id IS NULL AND pending_repair_operation_id IS NULL AND pending_fresh_epoch IS NULL
      AND pending_proof_digest IS NULL AND pending_source_plan_digest IS NULL AND pending_repair_plan_digest IS NULL
      AND pending_repair_admission_digest IS NULL AND pending_approval_id IS NULL AND pending_transaction_id IS NULL)
    OR (protocol_state = 'RECOVERY_PENDING' AND pending_operation_id IS NOT NULL AND pending_repair_operation_id IS NULL
      AND pending_fresh_epoch IS NOT NULL AND pending_fresh_epoch <> epoch_id AND pending_proof_digest ~ '^[0-9a-f]{64}$'
      AND pending_source_plan_digest ~ '^[0-9a-f]{64}$' AND pending_repair_plan_digest IS NULL AND pending_repair_admission_digest IS NULL
      AND pending_approval_id IS NULL AND pending_transaction_id IS NULL)
    OR (protocol_state = 'REPAIR_PREPARED' AND pending_operation_id IS NOT NULL AND pending_repair_operation_id IS NOT NULL
      AND pending_fresh_epoch IS NOT NULL AND pending_fresh_epoch <> epoch_id AND pending_proof_digest ~ '^[0-9a-f]{64}$'
      AND pending_source_plan_digest ~ '^[0-9a-f]{64}$' AND pending_repair_plan_digest ~ '^[0-9a-f]{64}$'
      AND pending_repair_admission_digest ~ '^[0-9a-f]{64}$' AND pending_approval_id IS NOT NULL AND pending_transaction_id IS NULL)
    OR (protocol_state = 'COMMIT_RECONCILIATION' AND pending_operation_id IS NOT NULL AND pending_repair_operation_id IS NOT NULL
      AND pending_fresh_epoch IS NOT NULL AND pending_fresh_epoch <> epoch_id AND pending_proof_digest ~ '^[0-9a-f]{64}$'
      AND pending_source_plan_digest ~ '^[0-9a-f]{64}$' AND pending_repair_plan_digest ~ '^[0-9a-f]{64}$'
      AND pending_repair_admission_digest ~ '^[0-9a-f]{64}$' AND pending_approval_id IS NOT NULL AND pending_transaction_id IS NOT NULL)
    OR (protocol_state = 'FENCED')
  );

ALTER TABLE public.platform_schema_backfill_operations
  ALTER COLUMN commit_lsn DROP NOT NULL;

-- A PITR restore can legitimately erase the source operation row while the
-- independent ledger retains its committed outcome. Repair source identity is
-- therefore an authenticated external reference, not an FK into the rewound DB.
DO $$
DECLARE constraint_name text;
BEGIN
  SELECT conname INTO constraint_name FROM pg_catalog.pg_constraint
   WHERE conrelid = 'public.platform_schema_backfill_operations'::regclass
     AND contype = 'f' AND pg_catalog.pg_get_constraintdef(oid) LIKE '%source_operation_id%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE pg_catalog.format('ALTER TABLE public.platform_schema_backfill_operations DROP CONSTRAINT %I', constraint_name);
  END IF;
  SELECT conname INTO constraint_name FROM pg_catalog.pg_constraint
   WHERE conrelid = 'public.platform_schema_backfill_progress'::regclass
     AND contype = 'f' AND pg_catalog.pg_get_constraintdef(oid) LIKE '%source_operation_id%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE pg_catalog.format('ALTER TABLE public.platform_schema_backfill_progress DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

CREATE FUNCTION public.platform_schema_backfill_epoch_transition_guard_v1()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR (to_jsonb(NEW) - 'epoch_id' - 'proof_digest' - 'protocol_state' - 'pending_operation_id' - 'pending_repair_operation_id'
         - 'pending_fresh_epoch' - 'pending_proof_digest' - 'pending_source_plan_digest' - 'pending_repair_plan_digest'
         - 'pending_repair_admission_digest' - 'pending_approval_id' - 'pending_transaction_id' - 'updated_at')
        <> (to_jsonb(OLD) - 'epoch_id' - 'proof_digest' - 'protocol_state' - 'pending_operation_id' - 'pending_repair_operation_id'
         - 'pending_fresh_epoch' - 'pending_proof_digest' - 'pending_source_plan_digest' - 'pending_repair_plan_digest'
         - 'pending_repair_admission_digest' - 'pending_approval_id' - 'pending_transaction_id' - 'updated_at')
     OR NOT (
       (OLD.protocol_state = 'FENCED' AND NEW.protocol_state = 'ACTIVE')
       OR (OLD.protocol_state = 'ACTIVE' AND NEW.protocol_state = 'RECOVERY_PENDING' AND NEW.epoch_id = OLD.epoch_id AND NEW.proof_digest = OLD.proof_digest)
       OR (OLD.protocol_state = 'RECOVERY_PENDING' AND NEW.protocol_state IN ('REPAIR_PREPARED','FENCED') AND NEW.epoch_id = OLD.epoch_id AND NEW.proof_digest = OLD.proof_digest)
       OR (OLD.protocol_state = 'REPAIR_PREPARED' AND NEW.protocol_state IN ('COMMIT_RECONCILIATION','FENCED') AND NEW.epoch_id = OLD.epoch_id AND NEW.proof_digest = OLD.proof_digest)
       OR (OLD.protocol_state = 'COMMIT_RECONCILIATION' AND NEW.protocol_state IN ('ACTIVE','FENCED')
           AND ((NEW.protocol_state = 'FENCED' AND NEW.epoch_id = OLD.epoch_id AND NEW.proof_digest = OLD.proof_digest)
             OR (NEW.protocol_state = 'ACTIVE' AND NEW.epoch_id = OLD.pending_fresh_epoch AND NEW.proof_digest = OLD.pending_proof_digest)))
     ) THEN
    RAISE EXCEPTION 'M03_BACKFILL_EPOCH_TRANSITION_REFUSED' USING ERRCODE = '42501';
  END IF;
  IF NEW.protocol_state = 'ACTIVE' THEN
    NEW.pending_operation_id := NULL; NEW.pending_repair_operation_id := NULL; NEW.pending_fresh_epoch := NULL;
    NEW.pending_proof_digest := NULL; NEW.pending_source_plan_digest := NULL; NEW.pending_repair_plan_digest := NULL;
    NEW.pending_repair_admission_digest := NULL; NEW.pending_approval_id := NULL; NEW.pending_transaction_id := NULL;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER platform_schema_backfill_epoch_transition_guard_v1
  BEFORE UPDATE OR DELETE ON public.platform_schema_backfill_recovery_epochs
  FOR EACH ROW EXECUTE FUNCTION public.platform_schema_backfill_epoch_transition_guard_v1();
REVOKE ALL ON FUNCTION public.platform_schema_backfill_epoch_transition_guard_v1() FROM PUBLIC;
