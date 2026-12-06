-- Nyla HQ — tables for every agent's work (Phase 2–4).
-- Money in USD cents, times in UTC.

CREATE TABLE IF NOT EXISTS settings (
  key         text PRIMARY KEY,
  value       text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO settings (key, value) VALUES ('agency_commission_pct', '0') ON CONFLICT (key) DO NOTHING;

-- Sync bookkeeping for OnlyMonster pulls.
CREATE TABLE IF NOT EXISTS sync_state (
  key          text PRIMARY KEY,          -- e.g. tx:onlyfans:123, subs:onlyfans:123, accounts
  last_run_at  timestamptz,
  last_ok_at   timestamptz,
  cursor_time  timestamptz,               -- data synced up to this point
  last_error   text,
  rows_last    integer NOT NULL DEFAULT 0
);

-- transactions: keep the raw amount as OnlyMonster reports it.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS amount_cents bigint;

-- Fan list rebuild metadata.
ALTER TABLE fans ADD COLUMN IF NOT EXISTS platform text;
ALTER TABLE fans ADD COLUMN IF NOT EXISTS purchases integer NOT NULL DEFAULT 0;
ALTER TABLE fans ADD COLUMN IF NOT EXISTS subscribed_at timestamptz;
CREATE INDEX IF NOT EXISTS fans_segment ON fans (platform_account_id, segment);

-- Approvals: Audrey's review.
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS review_status text CHECK (review_status IN ('approved', 'changes', 'blocked'));
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS review_notes text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS card_updated_at timestamptz;

-- Mia: tasks and deadlines (also used by Atlas).
CREATE TABLE IF NOT EXISTS tasks (
  id           bigserial PRIMARY KEY,
  title        text NOT NULL,
  details      text,
  owner        text,                          -- person or agent name
  creator      text,
  due_at       timestamptz,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_open ON tasks (due_at) WHERE status = 'open';

-- Maya: what happened to each vault item.
CREATE TABLE IF NOT EXISTS content_items (
  id                text PRIMARY KEY,           -- OnlyMonster media id (or free text id)
  om_account_id     text,
  folder            text,
  media_type        text,
  title             text,
  tags              text[] NOT NULL DEFAULT '{}',
  status            text NOT NULL DEFAULT 'unused' CHECK (status IN ('unused', 'scheduled', 'used', 'retired')),
  used_for          text,                       -- ppv, post, mass message, free teaser…
  price_cents       bigint,
  used_at           timestamptz,
  notes             text,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Sophie: recruitment pipeline.
CREATE TABLE IF NOT EXISTS recruit_leads (
  id            bigserial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('creator', 'chatter', 'staff')),
  name          text NOT NULL,
  handle        text,
  platform      text,
  contact       text,
  source        text,
  followers     integer,
  stage         text NOT NULL DEFAULT 'new'
                CHECK (stage IN ('new', 'qualified', 'contacted', 'replied', 'interview', 'assessment', 'offer', 'signed', 'rejected')),
  score         integer CHECK (score BETWEEN 0 AND 100),
  next_step_at  timestamptz,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, handle)
);

-- Nova: saved research and opportunities.
CREATE TABLE IF NOT EXISTS research_items (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('trend', 'competitor', 'format', 'story', 'idea')),
  title       text NOT NULL,
  summary     text,
  url         text,
  score       integer CHECK (score BETWEEN 0 AND 100),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Ruby: creative briefs (Leo works from them).
CREATE TABLE IF NOT EXISTS briefs (
  id          bigserial PRIMARY KEY,
  title       text NOT NULL,
  format      text,                       -- reel, short, long video, thumbnail, ad, graphic
  goal        text,
  hook        text,
  script      text,
  shots       text,
  notes       text,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'in_edit', 'done', 'dropped')),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Leo: render jobs (leo-render picks them up).
CREATE TABLE IF NOT EXISTS video_jobs (
  id            bigserial PRIMARY KEY,
  brief_id      bigint REFERENCES briefs(id) ON DELETE SET NULL,
  source_url    text NOT NULL,
  plan          jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'downloading', 'transcribing', 'rendering', 'uploading', 'done', 'failed')),
  progress      integer NOT NULL DEFAULT 0,
  transcript    jsonb,
  preview_url   text,
  output_url    text,
  srt_url       text,
  error         text,
  attempts      integer NOT NULL DEFAULT 0,
  locked_at     timestamptz,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS video_jobs_queue ON video_jobs (created_at) WHERE status = 'queued';

-- Luna: content calendar.
CREATE TABLE IF NOT EXISTS calendar_posts (
  id             bigserial PRIMARY KEY,
  platform       text NOT NULL CHECK (platform IN ('x', 'instagram', 'tiktok', 'reddit', 'telegram', 'onlyfans', 'fansly', 'other')),
  scheduled_at   timestamptz NOT NULL,
  caption        text NOT NULL,
  media          text,
  hashtags       text,
  status         text NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'awaiting_approval', 'approved', 'posted', 'failed', 'cancelled')),
  approval_id    bigint REFERENCES approvals(id) ON DELETE SET NULL,
  post_url       text,
  notes          text,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calendar_time ON calendar_posts (scheduled_at);

-- Jade: campaigns.
CREATE TABLE IF NOT EXISTS campaigns (
  id               bigserial PRIMARY KEY,
  name             text NOT NULL,
  channel          text NOT NULL,              -- x_ads, reddit, shoutout, organic, other
  status           text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'awaiting_approval', 'live', 'paused', 'ended')),
  budget_cents     bigint,
  spend_cents      bigint NOT NULL DEFAULT 0,
  tracking_link_id text,
  start_at         timestamptz,
  end_at           timestamptz,
  notes            text,
  approval_id      bigint REFERENCES approvals(id) ON DELETE SET NULL,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- Bella: sales CRM.
CREATE TABLE IF NOT EXISTS crm_leads (
  id            bigserial PRIMARY KEY,
  company       text,
  contact_name  text NOT NULL,
  contact       text,
  kind          text NOT NULL DEFAULT 'management' CHECK (kind IN ('management', 'consulting', 'sponsorship', 'partnership', 'press', 'other')),
  stage         text NOT NULL DEFAULT 'new'
                CHECK (stage IN ('new', 'qualified', 'contacted', 'call_booked', 'proposal', 'negotiation', 'won', 'lost')),
  value_cents   bigint,
  next_step     text,
  next_step_at  timestamptz,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Ella: reminders.
CREATE TABLE IF NOT EXISTS reminders (
  id          bigserial PRIMARY KEY,
  text        text NOT NULL,
  due_at      timestamptz NOT NULL,
  done        boolean NOT NULL DEFAULT false,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders (due_at) WHERE NOT done;

-- Oscar: expenses, invoices, documents.
CREATE TABLE IF NOT EXISTS expenses (
  id            bigserial PRIMARY KEY,
  spent_on      date NOT NULL,
  category      text NOT NULL,
  vendor        text,
  amount_cents  bigint NOT NULL,
  currency      text NOT NULL DEFAULT 'USD',
  notes         text,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS invoices (
  id            bigserial PRIMARY KEY,
  direction     text NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
  counterparty  text NOT NULL,
  number        text,
  amount_cents  bigint NOT NULL,
  currency      text NOT NULL DEFAULT 'USD',
  issued_on     date,
  due_on        date,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('draft', 'open', 'paid', 'overdue', 'void')),
  notes         text,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS documents (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('contract_draft', 'policy', 'note', 'report', 'other')),
  title       text NOT NULL,
  body        text NOT NULL,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'final', 'archived')),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Cara: refresher assignments are recorded on training_sessions; a scenario key helps reports.
ALTER TABLE training_sessions ADD COLUMN IF NOT EXISTS scenario text;
