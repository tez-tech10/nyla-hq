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
6. Deploy hq-core first (it creates the tables), then hermes.

### OnlyMonster
1. API key: read permissions for accounts, dashboard, traffic metrics, members, metrics, fans, chat messages and vault, plus `traffic_links.edit`. **Leave all send, mass-message, campaign, subscribe and payout permissions off.** Put it in `OM_API_TOKEN`.
2. Webhook (API → Webhooks): URL `https://<hq-core domain>/webhooks/onlymonster`, events `chat.message`, `chat.message_sent`, `fans.ppv.purchased`, `fans.subscription.new_subscriber`, `fans.tip.received`, `accounts.transaction.created`. Copy the secret into `OM_WEBHOOK_SECRET`.

### Pin Hermes
After the first good deploy, set the hermes build variable `HERMES_IMAGE` to the exact tag or digest that worked, so updates only happen when you choose.

## 2. Day to day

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

**Change an agent:** edit `agents.json` (tools, groups, model, cap) or `hermes/souls/<id>.md`, push. Railway redeploys; memory and sessions are kept.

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
