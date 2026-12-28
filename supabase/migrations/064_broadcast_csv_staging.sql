-- ============================================================
-- 064_broadcast_csv_staging.sql — staged broadcast CSV uploads
-- and per-recipient header/button variable storage
--
-- Additive, idempotent migration. Safe to run multiple times.
--
-- Why this exists:
--   1. Previously, broadcast CSV uploads were parsed in the browser,
--      stripped of all extra columns, and discarded after Step 2.
--      Storing the parsed rows (every cell as exact text) in a
--      tenant-scoped staging table lets Step 3 offer every CSV
--      column as a variable source, lets Step 4 compute review and
--      skip counts in the database (responsive at 50,000+ rows),
--      and lets drafts reopen with their uploaded file intact.
--   2. Abandoned uploads (never attached to a broadcast) expire
--      after 7 days and are purged via cleanup_expired_broadcast_csv_uploads().
--   3. Final resolved values are ALWAYS frozen on broadcast_recipients
--      at create/schedule time, so scheduled sends never depend on
--      the staging rows surviving cleanup.
--   4. Adds nullable header_text_param and button_params on
--      broadcast_recipients so text-header {{1}} and dynamic URL
--      button {{1}} variables freeze and resume cleanly alongside
--      body template_params and carousel_params.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Staged CSV uploads (metadata per uploaded file)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.broadcast_csv_uploads (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by          uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  -- Nullable until a broadcast is created/scheduled from this upload.
  -- ON DELETE SET NULL keeps staging metadata decoupled from campaign deletion.
  broadcast_id        uuid REFERENCES public.broadcasts(id) ON DELETE SET NULL,
  file_name           text NOT NULL,
  -- Array of { key, label, raw, sample, isDuplicate, isBlank, index }
  headers             jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Array of plain-text warnings (duplicate/blank headers)
  header_warnings     jsonb NOT NULL DEFAULT '[]'::jsonb,
  row_count           integer NOT NULL DEFAULT 0,
  valid_row_count     integer NOT NULL DEFAULT 0,
  unique_number_count integer NOT NULL DEFAULT 0,
  repeated_row_count  integer NOT NULL DEFAULT 0,
  invalid_row_count   integer NOT NULL DEFAULT 0,
  -- Abandoned uploads (broadcast_id IS NULL) are deleted after 7 days.
  expires_at          timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_broadcast_csv_uploads_account
  ON public.broadcast_csv_uploads (account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_broadcast_csv_uploads_expires
  ON public.broadcast_csv_uploads (expires_at)
  WHERE broadcast_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_broadcast_csv_uploads_broadcast
  ON public.broadcast_csv_uploads (broadcast_id)
  WHERE broadcast_id IS NOT NULL;

-- ------------------------------------------------------------
-- 2. Staged CSV rows (every cell stored verbatim as text JSON)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.broadcast_csv_upload_rows (
  id               bigserial PRIMARY KEY,
  upload_id        uuid NOT NULL REFERENCES public.broadcast_csv_uploads(id) ON DELETE CASCADE,
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- 1-based physical line number from the uploaded CSV file
  row_number       integer NOT NULL,
  phone_raw        text,
  -- Digits-only normalized phone (matches contacts.phone_normalized)
  phone_normalized text,
  is_valid         boolean NOT NULL DEFAULT false,
  invalid_reason   text,
  -- Every cell stored verbatim as string, keyed by header.key
  cells            jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_broadcast_csv_upload_rows_page
  ON public.broadcast_csv_upload_rows (upload_id, row_number);

CREATE INDEX IF NOT EXISTS idx_broadcast_csv_upload_rows_valid
  ON public.broadcast_csv_upload_rows (upload_id, is_valid, row_number);

CREATE INDEX IF NOT EXISTS idx_broadcast_csv_upload_rows_phone
  ON public.broadcast_csv_upload_rows (upload_id, phone_normalized)
  WHERE phone_normalized IS NOT NULL;

-- ------------------------------------------------------------
-- 3. Row-Level Security (tenant-scoped, viewer read / agent write)
-- ------------------------------------------------------------
ALTER TABLE public.broadcast_csv_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.broadcast_csv_upload_rows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS broadcast_csv_uploads_select ON public.broadcast_csv_uploads;
CREATE POLICY broadcast_csv_uploads_select
  ON public.broadcast_csv_uploads FOR SELECT
  USING (public.is_account_member(account_id));

DROP POLICY IF EXISTS broadcast_csv_uploads_insert ON public.broadcast_csv_uploads;
CREATE POLICY broadcast_csv_uploads_insert
  ON public.broadcast_csv_uploads FOR INSERT
  WITH CHECK (public.is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS broadcast_csv_uploads_update ON public.broadcast_csv_uploads;
CREATE POLICY broadcast_csv_uploads_update
  ON public.broadcast_csv_uploads FOR UPDATE
  USING (public.is_account_member(account_id, 'agent'))
  WITH CHECK (public.is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS broadcast_csv_uploads_delete ON public.broadcast_csv_uploads;
CREATE POLICY broadcast_csv_uploads_delete
  ON public.broadcast_csv_uploads FOR DELETE
  USING (public.is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS broadcast_csv_upload_rows_select ON public.broadcast_csv_upload_rows;
CREATE POLICY broadcast_csv_upload_rows_select
  ON public.broadcast_csv_upload_rows FOR SELECT
  USING (public.is_account_member(account_id));

DROP POLICY IF EXISTS broadcast_csv_upload_rows_insert ON public.broadcast_csv_upload_rows;
CREATE POLICY broadcast_csv_upload_rows_insert
  ON public.broadcast_csv_upload_rows FOR INSERT
  WITH CHECK (public.is_account_member(account_id, 'agent'));

DROP POLICY IF EXISTS broadcast_csv_upload_rows_delete ON public.broadcast_csv_upload_rows;
CREATE POLICY broadcast_csv_upload_rows_delete
  ON public.broadcast_csv_upload_rows FOR DELETE
  USING (public.is_account_member(account_id, 'agent'));

-- ------------------------------------------------------------
-- 4. Additive per-recipient columns for header/button variables
-- ------------------------------------------------------------
ALTER TABLE public.broadcast_recipients
  ADD COLUMN IF NOT EXISTS header_text_param text,
  ADD COLUMN IF NOT EXISTS button_params jsonb;

COMMENT ON COLUMN public.broadcast_recipients.header_text_param IS
  'Frozen per-recipient value for a TEXT header {{1}} variable. NULL when template has no dynamic text header.';

COMMENT ON COLUMN public.broadcast_recipients.button_params IS
  'Frozen per-recipient URL button variable overrides keyed by button index (e.g. {"0": "ABC123"}). NULL when template has no dynamic URL button variables.';

-- ------------------------------------------------------------
-- 5. DB-side stats RPC (fast at 50,000+ rows)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.compute_broadcast_csv_stats(
  p_upload_id uuid,
  p_account_id uuid,
  p_exclude_tag_ids uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS TABLE (
  total_rows integer,
  valid_rows integer,
  unique_numbers integer,
  repeated_rows integer,
  invalid_rows integer,
  existing_contacts integer,
  new_contacts integer,
  excluded_rows integer
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH base AS (
    SELECT
      r.is_valid,
      r.phone_normalized
    FROM public.broadcast_csv_upload_rows r
    WHERE r.upload_id = p_upload_id
      AND r.account_id = p_account_id
  ),
  distinct_valid AS (
    SELECT DISTINCT phone_normalized
    FROM base
    WHERE is_valid = true
      AND phone_normalized IS NOT NULL
  ),
  existing_phones AS (
    SELECT DISTINCT dv.phone_normalized
    FROM distinct_valid dv
    INNER JOIN public.contacts c
      ON c.account_id = p_account_id
     AND c.phone_normalized = dv.phone_normalized
  ),
  excluded_phones AS (
    SELECT DISTINCT c.phone_normalized
    FROM public.contacts c
    INNER JOIN public.contact_tags ct
      ON ct.contact_id = c.id
    WHERE c.account_id = p_account_id
      AND c.phone_normalized IS NOT NULL
      AND cardinality(COALESCE(p_exclude_tag_ids, ARRAY[]::uuid[])) > 0
      AND ct.tag_id = ANY(p_exclude_tag_ids)
  )
  SELECT
    COUNT(*)::integer AS total_rows,
    COUNT(*) FILTER (WHERE is_valid = true)::integer AS valid_rows,
    (SELECT COUNT(*)::integer FROM distinct_valid) AS unique_numbers,
    GREATEST(
      0,
      COUNT(*) FILTER (WHERE is_valid = true)::integer -
      (SELECT COUNT(*)::integer FROM distinct_valid)
    ) AS repeated_rows,
    COUNT(*) FILTER (WHERE is_valid = false)::integer AS invalid_rows,
    (SELECT COUNT(*)::integer FROM existing_phones) AS existing_contacts,
    GREATEST(
      0,
      (SELECT COUNT(*)::integer FROM distinct_valid) -
      (SELECT COUNT(*)::integer FROM existing_phones)
    ) AS new_contacts,
    CASE
      WHEN cardinality(COALESCE(p_exclude_tag_ids, ARRAY[]::uuid[])) = 0 THEN 0
      ELSE (
        SELECT COUNT(*)::integer
        FROM base b
        INNER JOIN excluded_phones ep
          ON ep.phone_normalized = b.phone_normalized
        WHERE b.is_valid = true
      )
    END AS excluded_rows
  FROM base;
$$;

-- ------------------------------------------------------------
-- 6. Abandoned upload cleanup (> 7 days, never attached)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_expired_broadcast_csv_uploads()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.broadcast_csv_uploads
  WHERE broadcast_id IS NULL
    AND expires_at < now();
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
