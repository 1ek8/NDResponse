-- Domain tables for conversations, messages, timeline, tenant keys, opt-outs, configs, llm traces.
CREATE TABLE IF NOT EXISTS tenant_keys (
  key_hash text PRIMARY KEY,
  key_ciphertext text NOT NULL,
  key_iv text NOT NULL,
  key_tag text NOT NULL,
  label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE TABLE IF NOT EXISTS ndr_cache (
  id bigserial PRIMARY KEY,
  key_hash text NOT NULL,
  ndr_id text NOT NULL,
  awb text NOT NULL,
  payload jsonb NOT NULL,
  reason_code text NOT NULL,
  brand text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  attempted_at timestamptz,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key_hash, ndr_id)
);
CREATE INDEX IF NOT EXISTS ndr_cache_key_hash_idx ON ndr_cache (key_hash);
CREATE INDEX IF NOT EXISTS ndr_cache_awb_idx ON ndr_cache (key_hash, awb);

CREATE TABLE IF NOT EXISTS conversations (
  id text PRIMARY KEY,
  public_token text NOT NULL UNIQUE,
  key_hash text NOT NULL,
  awb text NOT NULL,
  ndr_id text NOT NULL,
  brand text NOT NULL,
  reason_code text NOT NULL,
  language text NOT NULL CHECK (language IN ('en', 'hinglish', 'hi', 'ta')),
  mode text NOT NULL DEFAULT 'agent' CHECK (mode IN ('agent', 'human')),
  status text NOT NULL CHECK (status IN (
    'open', 'awaiting_customer', 'awaiting_confirm', 'committed', 'closed',
    'handoff', 'opted_out', 'rto_closed', 'closed_polite', 'write_failed'
  )),
  outcome_action text,
  outcome_payload jsonb,
  started_via text NOT NULL DEFAULT 'eval_hook',
  invite_channel text,
  invite_sent_at timestamptz,
  first_contacted_at timestamptz,
  reminder_count integer NOT NULL DEFAULT 0,
  awaiting_since timestamptz,
  committed_at timestamptz,
  closed_at timestamptz,
  cost_inr numeric(12, 6) NOT NULL DEFAULT 0,
  brand_config jsonb NOT NULL,
  brand_config_version integer NOT NULL DEFAULT 1,
  state_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  opening_messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversations_key_hash_idx ON conversations (key_hash);
CREATE INDEX IF NOT EXISTS conversations_status_idx ON conversations (status);
CREATE INDEX IF NOT EXISTS conversations_created_at_idx ON conversations (created_at);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_active_unique
  ON conversations (key_hash, awb)
  WHERE status NOT IN ('closed', 'handoff', 'opted_out', 'rto_closed', 'closed_polite', 'write_failed');

CREATE TABLE IF NOT EXISTS messages (
  id bigserial PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  sender text NOT NULL CHECK (sender IN ('customer', 'agent', 'human', 'system')),
  text_raw text NOT NULL,
  text_redacted text NOT NULL,
  idempotency_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages (conversation_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS messages_inbound_idem_unique
  ON messages (conversation_id, idempotency_hash)
  WHERE idempotency_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS timeline_events (
  id bigserial PRIMARY KEY,
  key_hash text NOT NULL,
  awb text NOT NULL,
  conversation_id text,
  type text NOT NULL,
  actor text NOT NULL,
  summary text NOT NULL,
  payload_redacted jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS timeline_events_key_hash_idx ON timeline_events (key_hash, awb, id);
CREATE INDEX IF NOT EXISTS timeline_events_conversation_idx ON timeline_events (conversation_id, id);

CREATE TABLE IF NOT EXISTS opt_outs (
  id bigserial PRIMARY KEY,
  key_hash text NOT NULL,
  phone_hash text NOT NULL,
  awb text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key_hash, phone_hash)
);
CREATE INDEX IF NOT EXISTS opt_outs_key_awb_idx ON opt_outs (key_hash, awb);

CREATE TABLE IF NOT EXISTS brand_configs (
  brand text PRIMARY KEY,
  tone text NOT NULL,
  allowed_actions jsonb NOT NULL,
  languages jsonb NOT NULL,
  greeting_style text NOT NULL DEFAULT 'standard',
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS llm_calls (
  id bigserial PRIMARY KEY,
  conversation_id text,
  key_hash text NOT NULL,
  purpose text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  prompt_redacted jsonb NOT NULL,
  response_redacted text NOT NULL,
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  cost_inr numeric(12, 6) NOT NULL DEFAULT 0,
  latency_ms integer NOT NULL DEFAULT 0,
  guardrail_status text NOT NULL DEFAULT 'not_checked',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_calls_key_hash_idx ON llm_calls (key_hash);
CREATE INDEX IF NOT EXISTS llm_calls_conversation_idx ON llm_calls (conversation_id);

CREATE TABLE IF NOT EXISTS eval_runs (
  id bigserial PRIMARY KEY,
  mode text NOT NULL,
  model text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  summary jsonb,
  report_path text
);

CREATE TABLE IF NOT EXISTS ops_sessions (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
