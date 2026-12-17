-- More than one active destination is ambiguous. Abort an upgrade with
-- inconsistent historical rows instead of picking an arbitrary bucket.
CREATE UNIQUE INDEX storage_configurations_single_active_idx
  ON public.storage_configurations (is_active) WHERE is_active;
--> statement-breakpoint
-- Existing sessions had no verifiable publication/provider binding. Keep
-- their records, but new code does not guess either destination.
ALTER TABLE public.upload_sessions ADD COLUMN publication_id text
  REFERENCES public.publications(id) ON DELETE RESTRICT;
