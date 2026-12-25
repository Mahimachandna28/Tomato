-- The cron (every minute) deletes queue de-duplication rows older than 24 h.
-- Without this index each run scanned the whole table (thousands of rows a
-- minute against the shared D1 read quota); with it, only the expired rows are read.
CREATE INDEX IF NOT EXISTS idx_processed_messages_created_at ON processed_messages (created_at);
