-- 005_workspace_notes.sql
-- Workspace phase 2: Markdown notes, tagged with the shared Workspace tags (#550).
CREATE TABLE IF NOT EXISTS workspace_notes (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title      TEXT        NOT NULL,
  body_md    TEXT        NOT NULL DEFAULT '',
  pinned     BOOLEAN     NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS workspace_notes_order ON workspace_notes (pinned DESC, updated_at DESC);
