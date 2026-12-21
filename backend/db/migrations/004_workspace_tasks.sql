-- 004_workspace_tasks.sql
-- Workspace phase 1: tasks, and tags shared by every Workspace app (#548).
CREATE TABLE IF NOT EXISTS workspace_tasks (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title        TEXT        NOT NULL,
  details      TEXT,
  priority     TEXT        NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  due_date     DATE,
  done         BOOLEAN     NOT NULL DEFAULT false,
  completed_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspace_tags (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_tags_name_lower ON workspace_tags (lower(name));

-- item_id points at a different table for each item_type, so it can't be a
-- foreign key: deleting an item must delete its rows here in the same transaction.
CREATE TABLE IF NOT EXISTS workspace_item_tags (
  tag_id    UUID NOT NULL REFERENCES workspace_tags(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('task', 'note', 'snippet', 'bookmark', 'routine')),
  item_id   UUID NOT NULL,
  PRIMARY KEY (tag_id, item_type, item_id)
);
CREATE INDEX IF NOT EXISTS workspace_item_tags_item ON workspace_item_tags (item_type, item_id);
