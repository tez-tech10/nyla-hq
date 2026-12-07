# Nyla HQ runbook

## 1. First-time setup

### Fast path: one script does Telegram and Railway
The Railway project "Nyla HQ" (Postgres, `hq-core`, `hermes`, the `/opt/data` volume, the public domain and the shared secret) already exists. `scripts/setup_telegram.py` does everything else from your own Telegram account:

1. Install Python 3.10+, then `pip install telethon`.
2. Get `api_id` and `api_hash` at https://my.telegram.org → API development tools.
3. Create a Railway project token: Nyla HQ → Settings → Tokens → environment `production`.
4. Have ready: Anthropic key, xAI key, OnlyMonster API key (webhook secret optional, can be added later).
5. Run `python scripts/setup_telegram.py`. It logs in to Telegram (code sent to your app), creates the 19 bots, sets privacy off and descriptions, creates the 5 groups, adds bots as admins, adds Nyla, and writes every variable into Railway.
6. In @BotFather, switch on **Bot-to-Bot Communication Mode** for the HQ bot (and Atlas). This setting has no chat command, so the script can't do it.
7. Tell Claude it's done: the GitHub source is then connected and both services deploy.

The script is safe to re-run; it skips finished steps. Telegram allows 20 bots per account, so if you already own more than one bot, delete unused ones first or run it from a second account. Delete `nyla_hq_setup_state.json` and `nyla_hq_setup.session` afterwards: they hold the bot tokens and a login to your account.

The manual steps below do the same thing by hand.

### Telegram (19 bots, 5 groups)
1. In @BotFather create 19 bots: one per agent in `agents.json` (17 + Penny Desk) and the HQ bot. Suggested usernames: `NylaHQ_Atlas_bot` … `NylaHQ_PennyDesk_bot`, `NylaHQ_HQ_bot`.
2. For every bot: **Bot Settings → Group Privacy → Turn off**, and turn **Bot-to-Bot Communication Mode on**.
3. Create the groups and add bots as admins:

| Group | Bots |
| --- | --- |
| Nyla HQ — Executive | Atlas, Audrey, HQ bot |
| Nyla HQ — Creators & Staff | Penny, Max, Cara, Mia, Maya, Sophie, Atlas, Audrey, HQ bot |
| Nyla HQ — Social & Production | Nova, Ruby, Leo, Luna, Jade, Atlas, Audrey, HQ bot |
| Nyla HQ — Sales & Business | Bella, Ella, Oscar, Victor, Atlas, Audrey, HQ bot |
| Chatter Room | Penny Desk (plus Nyla, Tez and the chatters) |

4. Collect: each group's chat id, Nyla's and Tez's numeric ids, and each bot's token.

### Railway
1. New project "Nyla HQ" → add **Postgres**.
2. Add service **hq-core** from this repo. Settings → *Config-as-code path* `hq-core/railway.json` (root directory stays `/`).
3. Add service **hermes** from this repo. *Config-as-code path* `hermes/railway.json`. Add a **volume** mounted at `/opt/data`.
4. Variables: copy `.env.example`. Put shared ones in *Shared Variables*, the rest on each service. `DATABASE_URL` on hq-core = `${{Postgres.DATABASE_URL}}`.
5. hq-core → *Networking* → generate a public domain (only `/webhooks/*` and `/health` matter publicly).
6. Add a **bucket** (Leo's finished videos), then service **leo-render** from this repo with *Config-as-code path* `leo-render/railway.json`. Give it `DATABASE_URL`, the bucket variables and one transcription key (see `.env.example`). No public domain needed.
7. Deploy hq-core first (it creates the tables), then hermes and leo-render.

### OnlyMonster
1. API key: read permissions for accounts, dashboard, traffic metrics, members, team metrics (`team_metrics.view`), fans and vault (`media_uploader.manage`; hq-core only reads), plus `traffic_links.edit` for approved links. Chat messages are **not** needed: reading them marks chats as read on OnlyFans, so no agent uses them. **Leave all send, mass-message, campaign, subscribe and payout permissions off.** Put it in `OM_API_TOKEN`.
2. Webhook (API → Webhooks): URL `https://<hq-core domain>/webhooks/onlymonster`, events `fans.ppv.purchased`, `fans.subscription.new_subscriber`, `fans.tip.received`, `accounts.transaction.created`. Copy the secret into `OM_WEBHOOK_SECRET`.

### Pin Hermes
After the first good deploy, set the hermes build variable `HERMES_IMAGE` to the exact tag or digest that worked, so updates only happen when you choose.

## 2. Day to day

**Owner commands (Telegram, any HQ group):**

| Command | What it does |
| --- | --- |
| `/approvals` | List what is waiting for you |
| `/pause all` or `/pause <agent>` | Emergency stop: no tools and no AI until resumed |
| `/resume all` or `/resume <agent>` | Undo a pause |
| `/ai` | Switch each agent between Haiku and Grok (applies when hermes restarts; automatic if RAILWAY_API_TOKEN is set) |
| `/permissions` | See standing permissions and revoke them |
| `/dashboard` (private chat with the HQ bot) | One-time login link to the dashboard (10 minutes, works once) |

**Dashboard:** `https://nyla-hq.netlify.app` (Netlify serves `hq-core/public`; `/api`, `/auth` and `/logout` are proxied to hq-core by `hq-core/public/netlify.toml`, so the login cookie stays on the Netlify address). hq-core needs `DASHBOARD_URL=https://nyla-hq.netlify.app`. Netlify setup once: Site `nyla-hq` → Site configuration → Build & deploy → Link repository `tez-tech10/nyla-hq`, branch `main`, base directory `hq-core/public`, build command empty, publish directory `.`. hq-core still serves the same files at `/app/` as a fallback. Overview, approvals (approve, ask for changes, deny), ranked task queue (pin to top), alert rules (edit thresholds, cooldowns, on/off, check now), health scores, AI costs and caps, agents (model, pause, schedule times), owner preferences, settings (targets, Cara's bands, commission, total AI budget, ranking and health weights, standing permissions) and the audit log. Every change is audited as `owner:<id> (dashboard)`.

**AI budget:** `global_daily_cap_usd` (default $2/day ≈ $60/month) stops all agents for the rest of the UTC day once reached, with a warning at 80%. Per-agent caps only catch one agent running away.

Approval cards have three buttons: Approve, Changes (you reply with what to change; the agent gets your note) and Deny. Cards expire after 72 hours by default: no answer means no. If Audrey blocked an item, Approve asks for a second tap within 60 seconds.

**Workspaces (creators and businesses):** `nyla` is the default creator, `agency` the business. Ask Mia to onboard a new one; you approve activation. Each workspace's data is separated by the database itself (row-level security), and each can switch agents on or off.
```sql
UPDATE workspaces SET targets = '{"monthly_revenue_usd": 15000}' WHERE id = 'nyla';   -- monthly target
SELECT id, name, status, services FROM workspaces;
```

**Audit log:** every tool call, approval decision, pause and model switch.
```sql
SELECT at, workspace_id, actor, action, outcome, error FROM audit_log ORDER BY at DESC LIMIT 50;
```

**Cara's score bands** live in `settings` (`cara_band_excellent` 90, `cara_band_pass` 80, `cara_band_retrain` 60, repeat-failure count and window).

**Requirement tracker:** `docs/requirements.csv` (SYS-06). Statuses: pending, in development, blocked, ready for testing, tested/pass, tested/fail, approved. Only the owner moves a row to approved.

**Scheduled reports:** each agent's schedule is in `agents.json` (`schedules`: cron in `HQ_TIMEZONE`, the prompt, posted to the agent's home group). On every hermes boot they are installed into that agent's Hermes cron as jobs named `hq:<id>`; jobs Nyla or an agent create themselves are left alone. Change a time or prompt → push → redeploy hermes.

**OnlyMonster data:** hq-core syncs transactions every 30 minutes (90 days back on the first run), subscriptions every 6 hours, and rebuilds fan lists at 03:00 UTC. A webhook for an account triggers that account's sync within a minute. Ask Max for `hq_sync_status`, or:
```sql
SELECT key, last_ok_at, rows_last, last_error FROM sync_state ORDER BY key;
```

**Agency commission and fan-list thresholds:**
```sql
UPDATE settings SET value = '30' WHERE key = 'agency_commission_pct';              -- 30%
INSERT INTO settings (key, value) VALUES ('commission_pct:<platform_account_id>', '25')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;                          -- per account
INSERT INTO settings (key, value) VALUES ('vip_threshold_cents', '50000'), ('high_spender_threshold_cents', '10000')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
```

**Video jobs:** Leo queues them; leo-render runs one at a time. Stuck or failed:
```sql
SELECT id, status, progress, attempts, error, updated_at FROM video_jobs ORDER BY id DESC LIMIT 10;
UPDATE video_jobs SET status = 'queued', attempts = 0, error = NULL WHERE id = <id>;   -- retry
```
Finished links are signed for 7 days; the files stay in the bucket under `leo/<date>/job-<id>/`. leo-render sleeps (Railway Serverless) until hq-core wakes it with `POST /kick`; hq-core also re-checks every 2 minutes for queued or stuck jobs.

**Connected accounts (Composio):** in Composio, create one MCP server per agent with only the apps that agent needs (Luna: X + Instagram; Ella: Zoho Mail + Calendar; Bella: Zoho Mail), connect Nyla's accounts, and put each URL in `COMPOSIO_MCP_URL_<AGENT>` on hermes.

**myreels for Ruby and Leo:** set `MYREELS_MCP_URL`, redeploy hermes, then once in the Railway shell: `hermes -p ruby mcp login myreels` and `hermes -p leo mcp login myreels`.

**Add a chatter:** add them to the Chatter Room; add their Telegram id to `CHATTER_TG_IDS` on hermes (for Cara Academy DMs) and redeploy hermes. Ask Mia to create their staff record.

**Raise or pause an agent's budget:**
```sql
INSERT INTO agent_budgets (agent, daily_cap_cents) VALUES ('max', 300)
ON CONFLICT (agent) DO UPDATE SET daily_cap_cents = EXCLUDED.daily_cap_cents, updated_at = now();
-- pause an agent completely:
UPDATE agent_budgets SET enabled = false WHERE agent = 'max';
```

**Spend today:**
```sql
SELECT agent, ROUND(SUM(cost_cents)/100.0, 2) AS usd FROM llm_usage
WHERE created_at >= date_trunc('day', now()) GROUP BY agent ORDER BY usd DESC;
```

**Change an agent:** edit `agents.json` (tools, groups, model, cap, schedules) or `hermes/souls/<id>.md`, push. Railway redeploys; memory and sessions are kept.

**Rotate secrets:** changing `HQ_SHARED_SECRET` on both services rotates every agent token at once (redeploy both).

**Logs:** hermes per-agent logs live in `/opt/data/profiles/<id>/logs/gateway.log` (Railway shell: `hermes -p <id> logs -f`).

## 3. Phase 0 acceptance checks
1. Each bot ignores DMs (except Cara from chatter ids) and ignores group messages from anyone but Nyla and Tez.
2. A plain question from Nyla in Creators & Staff is routed by the HQ bot to 1–3 agents, they answer, and Atlas summarises when 2+ answered.
3. Atlas posts a scheduled briefing in the Executive group.
4. `llm_usage` gets a row per AI call; an agent over its cap gets the budget message.
5. `om_accounts` (ask Max "which accounts are connected?") returns Nyla's real accounts.
6. A signed OnlyMonster webhook is stored once even when resent.
7. Ask Atlas to request a `test.echo` approval: buttons appear in Executive; Approve runs it.
8. Penny Desk cannot read revenue (its tools don't include any).
9. A chatter's "check in" and handover in the Chatter Room land in `shifts` / `handovers`.
10. After a hermes redeploy, agent memory is still there.
