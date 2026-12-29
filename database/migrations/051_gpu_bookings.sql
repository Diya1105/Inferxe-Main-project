-- 051: public.gpu_bookings - teams book time slots on the company's own GPU machine (no money involved).
--
-- STATUS: NOT APPLIED. Needs 000 only: public.organizations (teams), public.organization_members (team members),
-- public.profiles (primary key user_id text). Plan: docs/proposals/team-gpu-booking.md.
--
-- What it adds:
--   * public.gpu_bookings: one row per booking of the whole machine by one team (organization_id).
--     status 'booked' or 'cancelled'. Ending early shortens ends_at (to the next :00 or :30) and sets ended_early_at,
--     so the rest of the slot is free again. container_started_at / container_stopped_at are reported by the agent.
--   * Rules the database enforces, so they hold when two people book at the same moment:
--       - no two 'booked' bookings overlap (exclusion constraint on the time range; one machine, so no machine column);
--       - starts_at and ends_at fall on :00 or :30, whole minutes;
--       - a booking lasts 30 minutes to 8 hours;
--       - a team books at most 16 hours per week (Monday 00:00 to Monday 00:00, India time); a booking that spans two
--         weeks counts its hours in each. Trigger gpu_bookings_weekly_limit raises IXG01 (one transaction per team at a
--         time, via an advisory lock, so two bookings cannot both slip under the limit).
--   * Checked by the backend, not here: "book at most 14 days ahead", the booker is an active member of an active team.
--   * Security: RLS enabled with no policies (service_role bypasses RLS); PUBLIC, anon and authenticated get nothing;
--     service_role gets SELECT, INSERT, UPDATE (no DELETE: cancelled bookings stay as history).
--
-- No existing table or row is changed. Safe to re-run.
--
-- Pre-check (read-only). Expected: t NULL, orgs true, members true.
--   SELECT to_regclass('public.gpu_bookings') AS t,
--          to_regclass('public.organizations') IS NOT NULL AS orgs,
--          to_regclass('public.organization_members') IS NOT NULL AS members;
-- Rollback (deletes every booking):
--   DROP TABLE IF EXISTS public.gpu_bookings; DROP FUNCTION IF EXISTS public.gpu_bookings_weekly_limit();

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.gpu_bookings (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id      uuid NOT NULL REFERENCES public.organizations (id) ON DELETE CASCADE,
  booked_by            text REFERENCES public.profiles (user_id) ON DELETE SET NULL,
  starts_at            timestamptz NOT NULL,
  ends_at              timestamptz NOT NULL,
  status               text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')),
  cancelled_at         timestamptz,
  cancelled_by         text,
  ended_early_at       timestamptz,
  container_started_at timestamptz,
  container_stopped_at timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gpu_bookings_half_hours CHECK (
    starts_at = date_trunc('minute', starts_at) AND ends_at = date_trunc('minute', ends_at)
    AND extract(minute FROM starts_at)::int % 30 = 0 AND extract(minute FROM ends_at)::int % 30 = 0),
  CONSTRAINT gpu_bookings_length CHECK (ends_at - starts_at BETWEEN interval '30 minutes' AND interval '8 hours'),
  CONSTRAINT gpu_bookings_cancel_consistent CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT gpu_bookings_no_overlap EXCLUDE USING gist (tstzrange(starts_at, ends_at, '[)') WITH &&)
    WHERE (status = 'booked')
);

CREATE INDEX IF NOT EXISTS gpu_bookings_team_idx ON public.gpu_bookings (organization_id, starts_at);
CREATE INDEX IF NOT EXISTS gpu_bookings_booked_by_idx ON public.gpu_bookings (booked_by);
CREATE INDEX IF NOT EXISTS gpu_bookings_starts_idx ON public.gpu_bookings (starts_at);

CREATE OR REPLACE FUNCTION public.gpu_bookings_weekly_limit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_week  timestamptz;
  v_end   timestamptz;
  v_used  interval;
BEGIN
  IF NEW.status <> 'booked' THEN
    RETURN NEW;
  END IF;
  -- One booking change per team at a time, so two concurrent bookings cannot both pass the check.
  PERFORM pg_advisory_xact_lock(hashtext('gpu_bookings:' || NEW.organization_id::text));
  v_week := date_trunc('week', NEW.starts_at AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata';
  WHILE v_week < NEW.ends_at LOOP
    v_end := v_week + interval '7 days';
    SELECT coalesce(sum(least(b.ends_at, v_end) - greatest(b.starts_at, v_week)), interval '0')
      INTO v_used
      FROM public.gpu_bookings b
     WHERE b.organization_id = NEW.organization_id AND b.status = 'booked' AND b.id <> NEW.id
       AND b.starts_at < v_end AND b.ends_at > v_week;
    IF v_used + (least(NEW.ends_at, v_end) - greatest(NEW.starts_at, v_week)) > interval '16 hours' THEN
      RAISE EXCEPTION 'This team has used its 16 GPU hours for the week starting %.', to_char(v_week AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY')
        USING ERRCODE = 'IXG01';
    END IF;
    v_week := v_end;
  END LOOP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS gpu_bookings_weekly_limit ON public.gpu_bookings;
CREATE TRIGGER gpu_bookings_weekly_limit
  BEFORE INSERT OR UPDATE OF organization_id, starts_at, ends_at, status ON public.gpu_bookings
  FOR EACH ROW EXECUTE FUNCTION public.gpu_bookings_weekly_limit();

ALTER TABLE public.gpu_bookings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.gpu_bookings FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gpu_bookings_weekly_limit() FROM PUBLIC;
DO $migration$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.gpu_bookings FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.gpu_bookings_weekly_limit() FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.gpu_bookings TO service_role;
  END IF;
END
$migration$;

COMMIT;
