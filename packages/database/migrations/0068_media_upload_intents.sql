-- Sessions issued without this installation/revision binding remain historical;
-- pending legacy sessions must be restarted.
ALTER TABLE public.upload_sessions
  ADD COLUMN installation_id text,
  ADD COLUMN configuration_revision timestamptz,
  ADD COLUMN multipart_parts jsonb;
--> statement-breakpoint
-- Durable write-ahead record for API-proxied media. Never backfill guessed
-- destinations for objects written before this journal existed.
CREATE TABLE public.media_upload_intents (
  id text PRIMARY KEY,
  installation_id text NOT NULL,
  publication_id text NOT NULL REFERENCES public.publications(id),
  actor_id text REFERENCES public.users(id) ON DELETE SET NULL,
  request_key text UNIQUE,
  storage_configuration_id text REFERENCES public.storage_configurations(id),
  configuration_revision timestamptz,
  storage_key text NOT NULL UNIQUE,
  name text NOT NULL,
  display_name text NOT NULL,
  mime_type text NOT NULL,
  extension text NOT NULL,
  asset_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  width integer,
  height integer,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'published', 'expired')),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((storage_configuration_id IS NULL) = (configuration_revision IS NULL))
);
--> statement-breakpoint
CREATE INDEX media_upload_intents_recovery_idx ON public.media_upload_intents
  (installation_id, next_attempt_at, id) WHERE state IN ('pending', 'expired');
