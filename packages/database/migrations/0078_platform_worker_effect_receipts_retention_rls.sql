-- Additive, least-privilege RLS policy for bounded worker receipt retention pruning.
-- Preserves 0062_platform_worker_effect_receipts.sql byte-for-byte immutability.
-- Grants NO DELETE, UPDATE, or TRUNCATE privilege to PUBLIC or any database role.
-- Effective only for a separately provisioned role holding explicit GRANT DELETE,
-- strictly scoped to transaction-verified installation + application + tenant context.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'platform_worker_effect_receipts'
       AND policyname = 'platform_worker_effect_receipts_retention_delete_scope'
  ) THEN
    CREATE POLICY "platform_worker_effect_receipts_retention_delete_scope"
      ON "platform_worker_effect_receipts" FOR DELETE
      USING (
        "installation_id" = NULLIF(current_setting('vibress.installation_id', true), '')
        AND "application_id" = NULLIF(current_setting('vibress.application_id', true), '')
        AND "tenant_id" = NULLIF(current_setting('vibress.tenant_id', true), '')
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "platform_worker_effect_receipts_retention_idx"
  ON "platform_worker_effect_receipts" ("installation_id", "application_id", "tenant_id", "recorded_at");
