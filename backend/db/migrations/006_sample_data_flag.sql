-- 006_sample_data_flag.sql
-- Marks the dev sample data (#616), so the Deploy page can remove exactly what
-- it added and nothing else. Only the dev seeding code sets it; no create or
-- update schema accepts it. No backfill: this also runs on prod, where marking
-- rows by title could catch real posts. Re-runnable.
ALTER TABLE posts           ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE workspace_tasks ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE workspace_notes ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE workspace_tags  ADD COLUMN IF NOT EXISTS is_sample BOOLEAN NOT NULL DEFAULT false;
