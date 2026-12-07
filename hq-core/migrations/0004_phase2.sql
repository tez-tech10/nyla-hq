-- Phase 2: task ranking (SYS-11), trigger register (SYS-03), health scores (SYS-12),
-- owner preferences (SYS-10), dashboard sessions, schedule overrides.

-- ── Task ranking ──────────────────────────────────────────────────────────
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'routine'
  CHECK (kind IN ('security', 'compliance', 'deadline', 'revenue', 'growth', 'routine'));
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS revenue_potential_usd numeric(12,2);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS risk smallint NOT NULL DEFAULT 0 CHECK (risk BETWEEN 0 AND 3);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS time_saved_hours numeric(8,2);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS hard_deadline boolean NOT NULL DEFAULT false;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS depends_on bigint[] NOT NULL DEFAULT '{}';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS recurring boolean NOT NULL DEFAULT false;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS priority numeric(8,2) NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS priority_reason text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS pinned_priority numeric(8,2);   -- owner override
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS trigger_event_id bigint;
CREATE INDEX IF NOT EXISTS tasks_rank ON tasks (workspace_id, status, priority DESC);

CREATE TABLE IF NOT EXISTS task_rank_history (
  id          bigserial PRIMARY KEY,
  task_id     bigint NOT NULL,
  workspace_id text NOT NULL DEFAULT COALESCE(NULLIF(hq_ws(), '*'), hq_default_ws()) REFERENCES workspaces(id),
  old_priority numeric(8,2),
  new_priority numeric(8,2) NOT NULL,
  reason      text,
  changed_by  text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);

INSERT INTO settings (key, value) VALUES
  ('rank_weights', '{"revenue":30,"risk":20,"urgency":25,"growth":10,"time_saved":10,"age":5}')
ON CONFLICT (key) DO NOTHING;

-- ── Trigger register ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS triggers (
  id              bigserial PRIMARY KEY,
  workspace_id    text REFERENCES workspaces(id),       -- NULL = every active workspace of the right kind
  kind            text NOT NULL CHECK (kind IN (
                    'revenue_below_pace', 'inventory_low', 'staff_underperformance', 'sync_stale',
                    'approval_backlog', 'tasks_overdue', 'engagement_decline', 'renewals_drop')),
  name            text NOT NULL,
  params          jsonb NOT NULL DEFAULT '{}'::jsonb,   -- thresholds and windows
  owner_agents    text[] NOT NULL,                      -- first one owns the task
  escalate_to     text NOT NULL DEFAULT 'atlas',
  cooldown_hours  integer NOT NULL DEFAULT 72,
  enabled         boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trigger_events (
  id            bigserial PRIMARY KEY,
  trigger_id    bigint NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
  workspace_id  text NOT NULL REFERENCES workspaces(id),
  fired_at      timestamptz NOT NULL DEFAULT now(),
  evidence      jsonb NOT NULL,
  task_id       bigint,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolved_at   timestamptz,
  outcome       text
);
CREATE INDEX IF NOT EXISTS trigger_events_recent ON trigger_events (trigger_id, workspace_id, fired_at DESC);

-- Default register from the manual (p.28 / workflow 11). Thresholds are starting points, editable in the dashboard.
INSERT INTO triggers (kind, name, params, owner_agents, cooldown_hours) VALUES
  ('revenue_below_pace', 'Revenue below target pace', '{"pace_pct_below": 95}', ARRAY['max','victor'], 72),
  ('inventory_low', 'Content inventory below 7 days', '{"days_below": 7, "usage_window_days": 30}', ARRAY['maya','ruby'], 72),
  ('staff_underperformance', 'Repeated staff underperformance', '{"fails": 2, "window_days": 30, "avg_score_below": 60}', ARRAY['penny','cara'], 168),
  ('sync_stale', 'OnlyMonster data stale', '{"hours": 3}', ARRAY['atlas'], 12),
  ('approval_backlog', 'Approvals waiting too long', '{"count": 5, "hours": 24}', ARRAY['atlas'], 24),
  ('tasks_overdue', 'Overdue tasks piling up', '{"count": 5}', ARRAY['atlas','mia'], 48),
  ('renewals_drop', 'Subscription renewals dropping', '{"drop_pct": 25, "window_days": 7, "min_previous": 10}', ARRAY['max','penny'], 168),
  ('engagement_decline', 'Social engagement decline', '{"drop_pct": 25}', ARRAY['jade','nova'], 168)
ON CONFLICT DO NOTHING;
-- No social analytics source is connected yet: this one stays off until one is.
UPDATE triggers SET enabled = false WHERE kind = 'engagement_decline';

-- ── Health scores ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS health_scores (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL REFERENCES workspaces(id),
  day           date NOT NULL,
  score         numeric(5,1),            -- NULL when coverage is too low to be meaningful
  coverage_pct  numeric(5,1) NOT NULL,
  components    jsonb NOT NULL,          -- {revenue: {score, weight, value, source_at, note}, …}
  computed_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, day)
);
INSERT INTO settings (key, value) VALUES
  ('health_weights', '{"revenue":30,"staff":15,"inventory":15,"social":10,"profitability":20,"efficiency":10}'),
  ('health_alert_below', '60')
ON CONFLICT (key) DO NOTHING;

-- ── Owner preferences (versioned; predicted approval never counts) ─────────
CREATE TABLE IF NOT EXISTS owner_preferences (
  id            bigserial PRIMARY KEY,
  workspace_id  text REFERENCES workspaces(id),        -- NULL = general management preference
  category      text NOT NULL CHECK (category IN ('communication', 'reporting', 'risk', 'quality', 'decisions', 'instructions', 'other')),
  text          text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('explicit', 'inferred')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs_confirmation', 'removed')),
  confidence    numeric(3,2) NOT NULL DEFAULT 1.0,
  source        text NOT NULL,
  scope         text,
  version       integer NOT NULL DEFAULT 1,
  supersedes    bigint REFERENCES owner_preferences(id),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS owner_prefs_active ON owner_preferences (status, category);

-- ── Dashboard sessions (login links sent by the HQ bot) ───────────────────
CREATE TABLE IF NOT EXISTS dashboard_logins (
  nonce       text PRIMARY KEY,
  tg_user_id  text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);

-- ── Schedule overrides (edited in the dashboard, installed by hermes at boot) ─
CREATE TABLE IF NOT EXISTS schedule_overrides (
  agent        text NOT NULL,
  schedule_id  text NOT NULL,
  cron         text,
  enabled      boolean NOT NULL DEFAULT true,
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent, schedule_id)
);

-- Agent daily caps editable in the dashboard already live in agent_budgets.

-- Row-level security for the new workspace tables.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['task_rank_history'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ws_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY ws_isolation ON %I USING (hq_ws() IS NULL OR hq_ws() = ''*'' OR workspace_id = hq_ws()) '
      'WITH CHECK (hq_ws() IS NULL OR hq_ws() = ''*'' OR workspace_id = hq_ws())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hq_ws_role;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hq_ws_role;

-- Total AI budget per day across all agents (≈ $60 a month). Per-agent caps only stop a runaway agent.
INSERT INTO settings (key, value) VALUES ('global_daily_cap_usd', '2') ON CONFLICT (key) DO NOTHING;
