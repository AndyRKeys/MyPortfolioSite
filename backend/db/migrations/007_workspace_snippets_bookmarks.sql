-- 007_workspace_snippets_bookmarks.sql
-- Workspace phase 3: snippets (commands and code to copy) and bookmarks (saved
-- links), tagged with the shared Workspace tags (#551). is_sample marks the dev
-- sample data (#616); only the dev seeding code sets it. Re-runnable.
CREATE TABLE IF NOT EXISTS workspace_snippets (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title       TEXT        NOT NULL,
  body        TEXT        NOT NULL,
  language    TEXT,
  description TEXT,
  is_sample   BOOLEAN     NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- url is http or https only: the API refuses anything else (#551)
CREATE TABLE IF NOT EXISTS workspace_bookmarks (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  title       TEXT        NOT NULL,
  url         TEXT        NOT NULL,
  description TEXT,
  is_sample   BOOLEAN     NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
