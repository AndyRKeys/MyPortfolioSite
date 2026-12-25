-- 008_workspace_routines.sql
-- Workspace phase 4: routines, recurring chores that create a task when they
-- come due (#552). Tagged with the shared Workspace tags ('routine' is already
-- an allowed item_type). is_sample marks the dev sample data (#616).
-- Re-runnable.
CREATE TABLE IF NOT EXISTS workspace_routines (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title          TEXT        NOT NULL,
  details        TEXT,
  interval_unit  TEXT        NOT NULL CHECK (interval_unit IN ('day', 'week', 'month')),
  interval_count INT         NOT NULL CHECK (interval_count > 0),
  next_due       DATE        NOT NULL,
  lead_days      INT         NOT NULL DEFAULT 0 CHECK (lead_days >= 0),
  active         BOOLEAN     NOT NULL DEFAULT true,
  last_done_at   TIMESTAMPTZ,
  is_sample      BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A task made by a routine: routine_due is the due date it was made for,
-- kept even if the task's own due_date is edited. The unique index is what
-- makes "one task per routine per due date" hold, however many times the job
-- runs. Deleting a routine keeps its tasks (routine_id becomes NULL).
ALTER TABLE workspace_tasks ADD COLUMN IF NOT EXISTS routine_id  UUID REFERENCES workspace_routines(id) ON DELETE SET NULL;
ALTER TABLE workspace_tasks ADD COLUMN IF NOT EXISTS routine_due DATE;
CREATE UNIQUE INDEX IF NOT EXISTS workspace_tasks_routine_due ON workspace_tasks (routine_id, routine_due);
