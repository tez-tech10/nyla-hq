-- Phase 1: workspaces with row-level isolation, approvals v2, standing permissions,
-- audit log, emergency pause, notifications outbox, training bands, payroll, targets,
-- per-agent model choice.

-- ── Workspaces ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS workspaces (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'creator' CHECK (kind IN ('creator', 'business')),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('onboarding', 'active', 'paused', 'offboarded')),
  services    text[],            -- agent ids active for this workspace; NULL = all
  profile     jsonb NOT NULL DEFAULT '{}'::jsonb,   -- creator intelligence profile (brand, tone, boundaries…)
  targets     jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"monthly_revenue_usd": 15000}
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO workspaces (id, name, kind) VALUES ('nyla', 'Nyla Green', 'creator') ON CONFLICT (id) DO NOTHING;
INSERT INTO workspaces (id, name, kind) VALUES ('agency', 'Agency', 'business') ON CONFLICT (id) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('default_workspace', 'nyla') ON CONFLICT (key) DO NOTHING;

-- Profile versions (SYS-04: record source, date, owner and approval status).
CREATE TABLE IF NOT EXISTS workspace_profile_versions (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  profile       jsonb NOT NULL,
  changed_by    text NOT NULL,
  source        text,
  approved      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- The workspace of the current transaction ('*' or unset = admin/background).
CREATE OR REPLACE FUNCTION hq_ws() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.workspace', true), '') $$;

CREATE OR REPLACE FUNCTION hq_default_ws() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT COALESCE((SELECT value FROM settings WHERE key = 'default_workspace'), 'nyla') $$;

-- Role used inside workspace transactions. Superusers bypass RLS, so the app drops to this role.
DO $$ BEGIN
  CREATE ROLE hq_ws_role NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  EXECUTE format('GRANT hq_ws_role TO %I', current_user);
EXCEPTION WHEN others THEN NULL;
END $$;

-- Add workspace_id + policy to every business table.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'creators','platform_accounts','shifts','handovers','training_sessions','approvals','tasks',
    'content_items','recruit_leads','research_items','briefs','video_jobs','calendar_posts','campaigns',
    'crm_leads','reminders','expenses','invoices','documents'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS workspace_id text', t);
    EXECUTE format('UPDATE %I SET workspace_id = hq_default_ws() WHERE workspace_id IS NULL', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN workspace_id SET DEFAULT COALESCE(NULLIF(hq_ws(), ''*''), hq_default_ws())', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN workspace_id SET NOT NULL', t);
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (workspace_id) REFERENCES workspaces(id)', t, t || '_ws_fk');
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (workspace_id)', t || '_ws_idx', t);
  END LOOP;
END $$;

-- Fans and transactions inherit the workspace of their platform account.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS workspace_id text;
ALTER TABLE fans ADD COLUMN IF NOT EXISTS workspace_id text;
UPDATE transactions t SET workspace_id = COALESCE(p.workspace_id, hq_default_ws())
  FROM platform_accounts p WHERE p.platform_account_id = t.platform_account_id AND t.workspace_id IS NULL;
UPDATE transactions SET workspace_id = hq_default_ws() WHERE workspace_id IS NULL;
UPDATE fans f SET workspace_id = COALESCE(p.workspace_id, hq_default_ws())
  FROM platform_accounts p WHERE p.platform_account_id = f.platform_account_id AND f.workspace_id IS NULL;
UPDATE fans SET workspace_id = hq_default_ws() WHERE workspace_id IS NULL;

CREATE OR REPLACE FUNCTION hq_inherit_account_ws() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.workspace_id IS NULL THEN
    SELECT workspace_id INTO NEW.workspace_id FROM platform_accounts WHERE platform_account_id = NEW.platform_account_id;
    NEW.workspace_id := COALESCE(NEW.workspace_id, NULLIF(hq_ws(), '*'), hq_default_ws());
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS transactions_ws ON transactions;
CREATE TRIGGER transactions_ws BEFORE INSERT ON transactions FOR EACH ROW EXECUTE FUNCTION hq_inherit_account_ws();
DROP TRIGGER IF EXISTS fans_ws ON fans;
CREATE TRIGGER fans_ws BEFORE INSERT ON fans FOR EACH ROW EXECUTE FUNCTION hq_inherit_account_ws();
ALTER TABLE transactions ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE fans ALTER COLUMN workspace_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS transactions_ws_idx ON transactions (workspace_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS fans_ws_idx ON fans (workspace_id);

-- Moving an account to another workspace moves its history.
CREATE OR REPLACE FUNCTION hq_account_ws_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
    UPDATE transactions SET workspace_id = NEW.workspace_id WHERE platform_account_id = NEW.platform_account_id;
    UPDATE fans SET workspace_id = NEW.workspace_id WHERE platform_account_id = NEW.platform_account_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS platform_accounts_ws_moved ON platform_accounts;
CREATE TRIGGER platform_accounts_ws_moved AFTER UPDATE OF workspace_id ON platform_accounts
  FOR EACH ROW EXECUTE FUNCTION hq_account_ws_moved();

-- Recruitment handles are unique per workspace.
ALTER TABLE recruit_leads DROP CONSTRAINT IF EXISTS recruit_leads_kind_handle_key;
CREATE UNIQUE INDEX IF NOT EXISTS recruit_leads_ws_kind_handle ON recruit_leads (workspace_id, kind, handle);

-- ── Approvals v2 ──────────────────────────────────────────────────────────
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_status_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_status_check
  CHECK (status IN ('pending', 'approved', 'denied', 'changes_requested', 'expired', 'executed', 'failed'));
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS level smallint NOT NULL DEFAULT 3 CHECK (level IN (2, 3));
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS changes_notes text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS standing_permission_id bigint;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS details jsonb NOT NULL DEFAULT '{}'::jsonb; -- rationale, evidence, cost, risk, alternatives
UPDATE approvals SET expires_at = requested_at + interval '72 hours' WHERE expires_at IS NULL;

CREATE TABLE IF NOT EXISTS standing_permissions (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL DEFAULT COALESCE(NULLIF(hq_ws(), '*'), hq_default_ws()) REFERENCES workspaces(id),
  agent         text NOT NULL,
  action        text NOT NULL,
  limits        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"max_per_day": 3, "max_budget_usd": 50, "platforms": ["x"]}
  note          text,
  granted_by    text NOT NULL,
  approval_id   bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  revoked_by    text
);
CREATE INDEX IF NOT EXISTS standing_active ON standing_permissions (workspace_id, agent, action) WHERE revoked_at IS NULL;

-- ── Audit log (SYS / manual p.3) ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
  id            bigserial PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  workspace_id  text,
  actor         text NOT NULL,          -- agent id, 'owner:<tg id>', 'system'
  action        text NOT NULL,          -- tool name or event
  input         jsonb,
  approval_id   bigint,
  outcome       text NOT NULL CHECK (outcome IN ('ok', 'error', 'denied')),
  error         text,
  duration_ms   integer
);
CREATE INDEX IF NOT EXISTS audit_time ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_actor ON audit_log (actor, at DESC);

-- ── Emergency pause ───────────────────────────────────────────────────────
-- scope 'all' or an agent id. Active while resumed_at IS NULL.
CREATE TABLE IF NOT EXISTS pauses (
  id          bigserial PRIMARY KEY,
  scope       text NOT NULL,
  reason      text,
  paused_by   text NOT NULL,
  paused_at   timestamptz NOT NULL DEFAULT now(),
  resumed_by  text,
  resumed_at  timestamptz
);
CREATE INDEX IF NOT EXISTS pauses_active ON pauses (scope) WHERE resumed_at IS NULL;

-- ── Notifications outbox (the HQ bot delivers) ────────────────────────────
CREATE TABLE IF NOT EXISTS notifications (
  id          bigserial PRIMARY KEY,
  chat_key    text NOT NULL,                -- exec | team | social | business | chatters | dm:<tg id>
  text        text NOT NULL,
  priority    text NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal')),
  dedupe_key  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  error       text
);
CREATE INDEX IF NOT EXISTS notifications_unsent ON notifications (created_at) WHERE sent_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe ON notifications (dedupe_key) WHERE dedupe_key IS NOT NULL;

-- ── Training bands (CAR-02) ───────────────────────────────────────────────
ALTER TABLE training_sessions ADD COLUMN IF NOT EXISTS band text;
ALTER TABLE training_sessions ADD COLUMN IF NOT EXISTS action text;
ALTER TABLE training_sessions ADD COLUMN IF NOT EXISTS skills jsonb;   -- per-skill scores
INSERT INTO settings (key, value) VALUES
  ('cara_band_excellent', '90'), ('cara_band_pass', '80'), ('cara_band_retrain', '60'),
  ('cara_repeat_fail_count', '2'), ('cara_repeat_fail_days', '30')
ON CONFLICT (key) DO NOTHING;

-- ── Payroll (MAX-01/02) ───────────────────────────────────────────────────
ALTER TABLE staff ADD COLUMN IF NOT EXISTS pay_type text CHECK (pay_type IN ('hourly', 'percent', 'hourly_plus_percent', 'fixed'));
ALTER TABLE staff ADD COLUMN IF NOT EXISTS hourly_rate_cents integer;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS commission_pct numeric(5,2);
ALTER TABLE staff ADD COLUMN IF NOT EXISTS fixed_pay_cents integer;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS workspaces text[];  -- creators this person may work on; NULL = all

CREATE TABLE IF NOT EXISTS payroll_runs (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL DEFAULT COALESCE(NULLIF(hq_ws(), '*'), hq_default_ws()) REFERENCES workspaces(id),
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  lines         jsonb NOT NULL,          -- per staff: hours, sales, pay
  totals        jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'paid_recorded')),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ── Per-agent model choice (/ai) ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS agent_models (
  agent       text PRIMARY KEY,
  model       text NOT NULL CHECK (model IN ('haiku', 'grok')),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ── Row-level security on every workspace table ───────────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'creators','platform_accounts','fans','transactions','shifts','handovers','training_sessions','approvals',
    'tasks','content_items','recruit_leads','research_items','briefs','video_jobs','calendar_posts','campaigns',
    'crm_leads','reminders','expenses','invoices','documents','standing_permissions','payroll_runs'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ws_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY ws_isolation ON %I USING (hq_ws() IS NULL OR hq_ws() = ''*'' OR workspace_id = hq_ws()) '
      'WITH CHECK (hq_ws() IS NULL OR hq_ws() = ''*'' OR workspace_id = hq_ws())', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO hq_ws_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hq_ws_role;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hq_ws_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO hq_ws_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hq_ws_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO hq_ws_role;
