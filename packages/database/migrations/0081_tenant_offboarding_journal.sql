-- Additive migration 0081: persisted per-surface progress journal + legal-hold release
-- audit record for tenant offboarding jobs (M02-E11 inert completion).
-- Preserves 0061_legacy_cms_publication_identity.sql unchanged. Adds no grants and
-- no policies; existing 0064 FORCE RLS policy on the jobs table covers the new columns.

ALTER TABLE platform_tenant_offboarding_jobs
  ADD COLUMN IF NOT EXISTS journal_entries_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS legal_hold_release_json jsonb;
