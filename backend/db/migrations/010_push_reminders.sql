-- 010_push_reminders.sql
-- Push reminders (#549, part 3). Tasks and routines get an optional reminder
-- time (UK local time); a routine copies its time onto each task it makes.
--
-- notification_sends makes each reminder go out at most once: a send is
-- claimed by inserting its (kind, item_id, for_date) row before the push, so a
-- double tick, a restart or a second backend instance can't send it again.
-- The summary has no item (item_id NULL, hence NULLS NOT DISTINCT). The
-- "routine added a task" events wait here as 'queued' until the summary time.
-- item_id has no foreign key: a task can be deleted after its send.
-- Re-runnable.
ALTER TABLE workspace_tasks    ADD COLUMN IF NOT EXISTS reminder_time TIME;
ALTER TABLE workspace_routines ADD COLUMN IF NOT EXISTS reminder_time TIME;

CREATE TABLE IF NOT EXISTS notification_sends (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       TEXT        NOT NULL CHECK (kind IN ('task-reminder', 'morning-summary', 'routine-task', 'task-overdue')),
  item_id    UUID,
  for_date   DATE        NOT NULL,
  state      TEXT        NOT NULL CHECK (state IN ('queued', 'claimed', 'sent', 'failed', 'skipped')),
  attempts   INT         NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT notification_sends_once UNIQUE NULLS NOT DISTINCT (kind, item_id, for_date)
);
CREATE INDEX IF NOT EXISTS notification_sends_kind_state ON notification_sends (kind, state);
