-- Poller checkpoint state per tenant key (restart-safe dedupe still relies on domain uniqueness).
CREATE TABLE IF NOT EXISTS poller_state (
  key_hash text PRIMARY KEY,
  last_polled_at timestamptz,
  last_ndr_count integer NOT NULL DEFAULT 0,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
