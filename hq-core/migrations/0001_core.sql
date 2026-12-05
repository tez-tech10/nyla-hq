-- Nyla HQ — Phase 0 core schema.
-- Money is stored in USD cents, times in UTC (timestamptz).

CREATE TABLE IF NOT EXISTS creators (
  id            bigserial PRIMARY KEY,
  display_name  text NOT NULL,
  status        text NOT NULL DEFAULT 'active',
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform_accounts (
  id                   bigserial PRIMARY KEY,
  creator_id           bigint REFERENCES creators(id) ON DELETE SET NULL,
  platform             text NOT NULL CHECK (platform IN ('onlyfans', 'fansly')),
  om_account_id        text NOT NULL UNIQUE,
  platform_account_id  text NOT NULL,
  username             text,
  name                 text,
  raw                  jsonb,
  synced_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fans (
  platform_account_id   text NOT NULL,
  fan_id                text NOT NULL,
  username              text,
  first_seen_at         timestamptz NOT NULL DEFAULT now(),
  last_purchase_at      timestamptz,
  lifetime_spend_cents  bigint NOT NULL DEFAULT 0,
  sub_status            text,
  renews_at             timestamptz,
  segment               text,
  labels                jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform_account_id, fan_id)
);

CREATE TABLE IF NOT EXISTS transactions (
  id                   text PRIMARY KEY,           -- OnlyMonster transaction id
  platform             text NOT NULL,
  platform_account_id  text NOT NULL,
  fan_id               text,
  type                 text NOT NULL,              -- sub / ppv / tip / message / post / other
  status               text,
  gross_cents          bigint,
  net_cents            bigint,
  occurred_at          timestamptz NOT NULL,
  raw                  jsonb
);
CREATE INDEX IF NOT EXISTS transactions_account_time ON transactions (platform_account_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS transactions_fan ON transactions (platform_account_id, fan_id);

CREATE TABLE IF NOT EXISTS staff (
  id                bigserial PRIMARY KEY,
  name              text NOT NULL,
  role              text NOT NULL DEFAULT 'chatter' CHECK (role IN ('chatter', 'manager', 'other')),
  telegram_user_id  text UNIQUE,
  om_member_id      text,
  status            text NOT NULL DEFAULT 'active',
  joined_at         date,
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS shifts (
  id                bigserial PRIMARY KEY,
  staff_id          bigint REFERENCES staff(id) ON DELETE SET NULL,
  telegram_user_id  text NOT NULL,
  name              text NOT NULL,
  started_at        timestamptz NOT NULL DEFAULT now(),
  ended_at          timestamptz,
  source            text NOT NULL DEFAULT 'check_in' CHECK (source IN ('check_in', 'onlymonster'))
);
CREATE INDEX IF NOT EXISTS shifts_open ON shifts (telegram_user_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS shifts_time ON shifts (started_at DESC);

CREATE TABLE IF NOT EXISTS handovers (
  id                bigserial PRIMARY KEY,
  staff_id          bigint REFERENCES staff(id) ON DELETE SET NULL,
  shift_id          bigint REFERENCES shifts(id) ON DELETE SET NULL,
  telegram_user_id  text NOT NULL,
  name              text NOT NULL,
  creator           text,
  note              text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS handovers_time ON handovers (created_at DESC);

CREATE TABLE IF NOT EXISTS training_sessions (
  id                  bigserial PRIMARY KEY,
  telegram_user_id    text NOT NULL,
  name                text NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('practice', 'assessment')),
  score               integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  strengths           text,
  improvements        text,
  refresher_assigned  boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS training_time ON training_sessions (created_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id              bigserial PRIMARY KEY,
  agent           text NOT NULL,
  action          text NOT NULL,
  summary         text NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'denied', 'executed', 'failed')),
  requested_at    timestamptz NOT NULL DEFAULT now(),
  tg_chat_id      text,
  tg_message_id   bigint,
  decided_by      text,
  decided_at      timestamptz,
  executed_at     timestamptz,
  result          jsonb
);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status, requested_at);

CREATE TABLE IF NOT EXISTS webhook_events (
  id            bigserial PRIMARY KEY,
  body_sha256   text NOT NULL UNIQUE,     -- retries resend the same body, so this dedupes them
  delivery_id   text,
  event_type    text NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  signature_ok  boolean NOT NULL,
  payload       jsonb NOT NULL,
  processed_at  timestamptz,
  error         text
);
CREATE INDEX IF NOT EXISTS webhook_events_type ON webhook_events (event_type, received_at DESC);

CREATE TABLE IF NOT EXISTS llm_usage (
  id                   bigserial PRIMARY KEY,
  agent                text NOT NULL,
  provider             text NOT NULL,
  model                text,
  input_tokens         integer NOT NULL DEFAULT 0,
  output_tokens        integer NOT NULL DEFAULT 0,
  cache_read_tokens    integer NOT NULL DEFAULT 0,
  cache_write_tokens   integer NOT NULL DEFAULT 0,
  cost_cents           numeric(12, 4) NOT NULL DEFAULT 0,
  status_code          integer,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_usage_agent_time ON llm_usage (agent, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_budgets (
  agent            text PRIMARY KEY,
  daily_cap_cents  integer NOT NULL,
  enabled          boolean NOT NULL DEFAULT true,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rounds (
  id                bigserial PRIMARY KEY,
  chat_id           text NOT NULL,
  question_msg_id   bigint NOT NULL,
  question          text NOT NULL,
  asked_by          text NOT NULL,
  expected_agents   text[] NOT NULL,
  routed_msg_id     bigint,
  status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'summarizing', 'closed')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  closed_at         timestamptz
);
CREATE INDEX IF NOT EXISTS rounds_open ON rounds (chat_id, created_at DESC) WHERE status <> 'closed';

CREATE TABLE IF NOT EXISTS room_messages (
  id             bigserial PRIMARY KEY,
  group_chat_id  text NOT NULL,
  tg_message_id  bigint NOT NULL,
  sender         text NOT NULL,          -- nyla / tez / <agent id> / hq / other
  reply_to       bigint,
  text           text,
  round_id       bigint REFERENCES rounds(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_chat_id, tg_message_id)
);
CREATE INDEX IF NOT EXISTS room_messages_round ON room_messages (round_id);
