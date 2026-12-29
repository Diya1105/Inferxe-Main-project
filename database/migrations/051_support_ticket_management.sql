-- 051: Support ticket assignment, priority, and per-admin read tracking.
--
-- STATUS: NOT APPLIED. Needs 050_support_tickets.sql (public.support_tickets) and 000_baseline_schema.sql
-- (public.admin_users with primary key id uuid).
--
-- What it adds (strictly additive; existing tickets and migration 050 are preserved):
--   * public.support_tickets columns:
--       - assigned_admin_id uuid NULL REFERENCES public.admin_users(id) ON DELETE SET NULL
--       - assigned_at       timestamptz NULL
--       - priority          text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent'))
--     All existing rows receive priority = 'medium', assigned_admin_id = NULL, assigned_at = NULL.
--   * public.support_ticket_reads: multi-admin per-user read tracking.
--       - (ticket_id, admin_user_id) composite PRIMARY KEY
--       - ticket_id     -> public.support_tickets(id) ON DELETE CASCADE
--       - admin_user_id -> public.admin_users(id) ON DELETE CASCADE
--       - last_read_at  timestamptz NOT NULL DEFAULT now()
--   * Indexes:
--       - idx_support_tickets_assigned_status_updated (assigned_admin_id, status, updated_at DESC)
--       - idx_support_tickets_priority_status_updated (priority, status, updated_at DESC)
--       - idx_support_ticket_reads_admin (admin_user_id, ticket_id)
--   * Security: RLS enabled with no policies on support_ticket_reads; PUBLIC, anon, and authenticated revoked;
--     service_role granted SELECT, INSERT, UPDATE, DELETE (its default TRUNCATE/REFERENCES/TRIGGER/MAINTAIN revoked).
--
-- Safe to re-run (idempotent). Refuses (and changes nothing) if prerequisite tables are missing or if
-- support_ticket_reads / the new support_tickets columns already exist with incompatible definitions.
--
-- Pre-check (read-only). Expected: support_tickets non-null, admin_users non-null, reads NULL,
-- assigned_col false, priority_col false, roles {anon,authenticated,service_role}.
--   SELECT to_regclass('public.support_tickets') AS support_tickets,
--          to_regclass('public.admin_users') AS admin_users,
--          to_regclass('public.support_ticket_reads') AS reads,
--          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
--                    AND table_name = 'support_tickets' AND column_name = 'assigned_admin_id') AS assigned_col,
--          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
--                    AND table_name = 'support_tickets' AND column_name = 'priority') AS priority_col,
--          (SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles
--            WHERE rolname IN ('anon', 'authenticated', 'service_role')) AS roles;
--
-- Rollback (drops assignment, priority, and per-admin read state; preserves tickets and messages):
--   DROP TABLE IF EXISTS public.support_ticket_reads;
--   DROP INDEX IF EXISTS public.idx_support_tickets_assigned_status_updated;
--   DROP INDEX IF EXISTS public.idx_support_tickets_priority_status_updated;
--   ALTER TABLE public.support_tickets
--       DROP CONSTRAINT IF EXISTS support_tickets_assigned_admin_id_fkey,
--       DROP CONSTRAINT IF EXISTS support_tickets_priority_check,
--       DROP COLUMN IF EXISTS assigned_admin_id,
--       DROP COLUMN IF EXISTS assigned_at,
--       DROP COLUMN IF EXISTS priority;

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $migration$
BEGIN
  IF to_regclass('public.support_tickets') IS NULL THEN
    RAISE EXCEPTION 'public.support_tickets does not exist; apply 050_support_tickets.sql first';
  END IF;
  IF to_regclass('public.admin_users') IS NULL THEN
    RAISE EXCEPTION 'public.admin_users does not exist; apply 000_baseline_schema.sql first';
  END IF;
END
$migration$;

ALTER TABLE public.support_tickets
    ADD COLUMN IF NOT EXISTS assigned_admin_id uuid,
    ADD COLUMN IF NOT EXISTS assigned_at       timestamptz,
    ADD COLUMN IF NOT EXISTS priority          text NOT NULL DEFAULT 'medium';

DO $migration$
BEGIN
  -- Refuse incompatible pre-existing columns instead of silently hiding them behind IF NOT EXISTS.
  IF (SELECT string_agg(column_name || ' ' || data_type
                        || CASE WHEN is_nullable = 'NO' THEN ' not null' ELSE '' END, ', ' ORDER BY column_name)
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'support_tickets'
         AND column_name IN ('assigned_admin_id', 'assigned_at', 'priority'))
     IS DISTINCT FROM
     'assigned_admin_id uuid, assigned_at timestamp with time zone, priority text not null' THEN
    RAISE EXCEPTION 'public.support_tickets management columns exist with unexpected definitions; not changed';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.support_tickets'::regclass
       AND conname = 'support_tickets_assigned_admin_id_fkey'
  ) THEN
    ALTER TABLE public.support_tickets
      ADD CONSTRAINT support_tickets_assigned_admin_id_fkey
      FOREIGN KEY (assigned_admin_id) REFERENCES public.admin_users(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.support_tickets'::regclass
       AND conname = 'support_tickets_priority_check'
  ) THEN
    ALTER TABLE public.support_tickets
      ADD CONSTRAINT support_tickets_priority_check
      CHECK (priority IN ('low', 'medium', 'high', 'urgent'));
  END IF;
END
$migration$;

CREATE TABLE IF NOT EXISTS public.support_ticket_reads (
    ticket_id     uuid NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
    admin_user_id uuid NOT NULL REFERENCES public.admin_users(id) ON DELETE CASCADE,
    last_read_at  timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT support_ticket_reads_pkey PRIMARY KEY (ticket_id, admin_user_id)
);

DO $migration$
BEGIN
  -- IF NOT EXISTS must not hide a different table of the same name.
  IF (SELECT string_agg(column_name || ' ' || data_type
                        || CASE WHEN is_nullable = 'NO' THEN ' not null' ELSE '' END, ', ' ORDER BY ordinal_position)
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'support_ticket_reads')
     IS DISTINCT FROM
     'ticket_id uuid not null, admin_user_id uuid not null, last_read_at timestamp with time zone not null' THEN
    RAISE EXCEPTION 'public.support_ticket_reads exists with a different column list; not changed';
  END IF;
END
$migration$;

CREATE INDEX IF NOT EXISTS idx_support_tickets_assigned_status_updated
    ON public.support_tickets (assigned_admin_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_support_tickets_priority_status_updated
    ON public.support_tickets (priority, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_support_ticket_reads_admin
    ON public.support_ticket_reads (admin_user_id, ticket_id);

ALTER TABLE public.support_ticket_reads ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.support_ticket_reads FROM PUBLIC;
DO $migration$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.support_ticket_reads FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.support_ticket_reads TO service_role;
  END IF;
END
$migration$;

COMMIT;
