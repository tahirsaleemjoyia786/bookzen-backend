-- BookZen customer reminders migration.
-- Run ONCE in the Supabase SQL Editor (project: bookzen) BEFORE
-- deploying the reminders backend. Idempotent: safe to run twice.
-- No data is deleted or changed; this only adds one column and one
-- new table.

-- Shop-local timezone: appointment date/start_min are wall-clock
-- values in this timezone (default Pakistan time).
ALTER TABLE businesses
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Karachi';

-- One row per scheduled reminder. The unique key stops duplicates
-- after a restart or a repeated scheduling call. status moves
-- PENDING -> SENDING (claimed) -> SENT / SKIPPED / FAILED, with a
-- bounded retry back to PENDING (next_attempt_at) on send failure.
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL REFERENCES appointments (id),
  business_id TEXT NOT NULL REFERENCES businesses (id),
  kind TEXT NOT NULL, -- '24h' | '2h' | '1h' | '30m'
  send_at TIMESTAMPTZ NOT NULL,
  appointment_date TEXT,
  appointment_start_min INTEGER,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (appointment_id, kind, send_at)
);

CREATE INDEX IF NOT EXISTS idx_reminders_due
  ON reminders (status, send_at);
CREATE INDEX IF NOT EXISTS idx_reminders_appointment
  ON reminders (appointment_id);

-- Check (optional): both should return rows without error.
-- SELECT timezone FROM businesses LIMIT 1;
-- SELECT COUNT(*) FROM reminders;