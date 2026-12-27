-- Durable ledger for TMS writes and their idempotency/reconciliation state.
CREATE TABLE IF NOT EXISTS tms_writes (
  id bigserial PRIMARY KEY,
  conversation_id text NOT NULL,
  key_hash text NOT NULL,
  awb text NOT NULL,
  action text NOT NULL CHECK (action IN ('reattempt', 'address_update', 'prepaid', 'rto', 'opt_out')),
  payload jsonb NOT NULL,
  payload_hash text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'failed', 'needs_review')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, action)
);

CREATE INDEX IF NOT EXISTS tms_writes_key_hash_idx ON tms_writes (key_hash);
CREATE INDEX IF NOT EXISTS tms_writes_conversation_id_idx ON tms_writes (conversation_id);
