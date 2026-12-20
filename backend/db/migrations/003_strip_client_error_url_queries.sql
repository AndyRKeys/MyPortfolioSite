-- 003_strip_client_error_url_queries.sql
-- Remove query strings and fragments from stored client error URLs (#567).
-- Page URLs could carry secrets (e.g. /login/?token=<magic-link token>);
-- new reports are stripped at source and on ingest, this cleans existing rows.
-- Idempotent: rows without '?' or '#' are untouched, so re-running is a no-op.
UPDATE client_errors
   SET url = split_part(split_part(url, '#', 1), '?', 1)
 WHERE url ~ '[?#]';

UPDATE client_errors
   SET filename = split_part(split_part(filename, '#', 1), '?', 1)
 WHERE filename ~ '[?#]';
