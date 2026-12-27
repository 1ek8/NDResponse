-- Console sessions CSRF token and read-model indexes for console/metrics queries.
ALTER TABLE ops_sessions ADD COLUMN IF NOT EXISTS csrf_token text;

CREATE INDEX IF NOT EXISTS conversations_key_outcome_idx ON conversations (key_hash, outcome_action);
CREATE INDEX IF NOT EXISTS conversations_key_updated_idx ON conversations (key_hash, updated_at DESC);
CREATE INDEX IF NOT EXISTS timeline_events_key_type_idx ON timeline_events (key_hash, type);
CREATE INDEX IF NOT EXISTS tms_writes_key_status_idx ON tms_writes (key_hash, status);
CREATE INDEX IF NOT EXISTS ndr_cache_key_awb_idx ON ndr_cache (key_hash, awb);
