-- 0011_session_timebox_evidence.sql
-- ADR-0011 PR 4b-ii-b: the idle-session ("time-box") evidence check.
-- Founder-run, READ-ONLY, in the Supabase SQL Editor. NOT a migration.
-- Counts only: no ids, no emails, no tokens.
--
-- WHY THIS AND NOT A TOKEN TEST. Supabase enforces "Time-box user sessions"
-- at use time: a refresh is refused once now > session.created_at + time-box
-- (supabase/auth internal/models/sessions.go, SessionPastTimebox), and a
-- cleanup job deletes sessions more than 24 h past that point
-- (internal/models/cleanup.go). Nothing is stored per session. Proving the
-- refusal directly would mean keeping a live refresh token for 7 days
-- somewhere outside Supabase; in a public repo that is not acceptable, so
-- this check looks at the sessions table instead.
--
-- HOW TO READ IT (record the four numbers with the date in the monthly
-- evidence file under docs/security/compliance/):
--   * total_sessions > 0 is the positive control: the query sees sessions.
--   * older_than_8_days must be 0 once the time-box has been on for more
--     than 8 days (7-day time-box + the 24 h cleanup grace + slack). A
--     non-zero value means the time-box is off, longer than 7 days, or the
--     cleanup has not run yet: re-check the setting, then re-run the next day.
--   * oldest_session_age_hours is information only (should stay under ~192).
--   * older_than_7_days may be non-zero briefly (within the 24 h grace);
--     those sessions can no longer refresh even before they are deleted.
--
-- The time-box is NEVER shortened to test this: staging and production share
-- one Supabase auth project. Only the dashboard's own
-- DASHBOARD_SESSION_MAX_AGE_HOURS may be shortened on staging.

select
  count(*)                                                          as total_sessions,
  count(*) filter (where created_at < now() - interval '7 days')    as older_than_7_days,
  count(*) filter (where created_at < now() - interval '8 days')    as older_than_8_days,
  coalesce(floor(extract(epoch from now() - min(created_at)) / 3600), 0) as oldest_session_age_hours
from auth.sessions;
