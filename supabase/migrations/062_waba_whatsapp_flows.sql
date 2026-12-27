-- ============================================================
-- 062_waba_whatsapp_flows.sql
--
-- Scope WhatsApp Flows (Forms) to the currently connected WABA
-- (WhatsApp Business Account) and support syncing Meta-created flows
-- that have no local Flow JSON copy.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- 1. Add WABA scoping + soft-removal columns
ALTER TABLE public.whatsapp_flows
  ADD COLUMN IF NOT EXISTS waba_id TEXT,
  ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;

-- 2. Allow Meta-only flows (imported during sync) to have NULL flow_json
ALTER TABLE public.whatsapp_flows
  ALTER COLUMN flow_json DROP NOT NULL;

-- 3. Widen status CHECK to preserve Meta's full status vocabulary
--    ('error' remains local-only for failed creates)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.whatsapp_flows'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  ) THEN
    EXECUTE (
      SELECT 'ALTER TABLE public.whatsapp_flows DROP CONSTRAINT ' || quote_ident(conname)
      FROM pg_constraint c
      WHERE c.conrelid = 'public.whatsapp_flows'::regclass
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%status%'
      LIMIT 1
    );
  END IF;
END $$;

ALTER TABLE public.whatsapp_flows
  DROP CONSTRAINT IF EXISTS whatsapp_flows_status_check;

ALTER TABLE public.whatsapp_flows
  ADD CONSTRAINT whatsapp_flows_status_check
  CHECK (status IN ('draft', 'published', 'deprecated', 'blocked', 'throttled', 'error'));

-- 4. Replace (account_id, meta_flow_id) uniqueness with (waba_id, meta_flow_id)
--    so switching WABAs never collides and reconnecting re-adopts rows.
DROP INDEX IF EXISTS public.whatsapp_flows_account_meta_flow_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_flows_waba_meta_id
  ON public.whatsapp_flows (waba_id, meta_flow_id)
  WHERE waba_id IS NOT NULL AND meta_flow_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_whatsapp_flows_waba_status
  ON public.whatsapp_flows (waba_id, status)
  WHERE waba_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_whatsapp_flows_waba_id
  ON public.whatsapp_flows (waba_id)
  WHERE waba_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_whatsapp_flows_removed_at
  ON public.whatsapp_flows (removed_at)
  WHERE removed_at IS NOT NULL;
