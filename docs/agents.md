# Nyla HQ — agent analysis

What each agent is for, the data it needs, the tools it gets, what runs on a schedule, and what needs approval.
Tools live in `hq-core/src/tools/`; the allowlist per agent is `agents.json`. Schedules are Hermes cron jobs written
by `hermes/render.py` from `agents.json` and delivered to the agent's home group.

Legend: **R** = reads, **W** = writes to the HQ database, **A** = needs Nyla/Tez approval before it happens outside HQ.

## Data sources

| Source | What it gives | Notes |
| --- | --- | --- |
| OnlyMonster API | accounts, transactions, subscriptions, overview metrics, tracking/trial links, team members, chatter metrics, vault folders/media/tags, fan detail and notes | Read-only gateway in hq-core. Chat messages are **not** used: reading a chat through the API marks it as read on OnlyFans, which would disrupt chatters. |
| OnlyMonster webhooks | real-time purchases, tips, subscribers, messages | Stored, then trigger a quick sync of that account. |
| HQ database (Postgres) | everything agents record: staff, shifts, tasks, leads, briefs, calendar, campaigns, expenses… | Owned by hq-core. |
| twitterapi.io | tweet advanced search, user profiles, user tweets | Nova only. `TWITTERAPI_KEY`. |
| Composio (connected accounts) | X, Instagram, Zoho Mail/Calendar, X Ads | Optional per agent via `COMPOSIO_MCP_URL_<AGENT>`. |
| myreels MCP | AI teaser/trend videos for Nyla | Ruby and Leo, one-time OAuth login. |
| leo-render | video editing jobs (ffmpeg + transcription) | Separate Railway service. |

## Agents

### Atlas — COO & Head of AI (Grok)
- **Job:** chair every field group, summarise rounds, daily briefing, chase deadlines, escalate.
- **Tools:** `hq_daily_brief` (one call: revenue yesterday vs day before, open approvals, AI spend, overdue tasks, latest handovers, video jobs), `hq_room_round`, `hq_tasks_list`, `hq_usage_summary`, approvals.
- **Schedule:** 09:00 daily briefing → Executive.
- **Gap:** cross-group delegation is by @mention in the agent's group (Hermes `message_agent` is not available in Telegram sessions).

### Audrey — Quality & Compliance (Grok)
- **Job:** review anything public or money-related before Nyla sees the approval.
- **Tools:** `hq_review_queue` (pending approvals not yet reviewed), `hq_review_record` (verdict + notes, shown on the approval card).
- **Schedule:** every 2 hours: review the queue → Executive (only posts if something was reviewed).

### Penny — Chatter Operations (Haiku)
- **Job:** shifts, attendance, handovers, chatter performance, staffing gaps.
- **Tools:** `om_members`, `om_chatter_metrics` (messages, chats, paid messages sold, tips per chatter), `hq_shifts_recent`, `hq_handovers_recent`, `hq_staff_list`.
- **Schedule:** 10:00 daily chatter report → Creators & Staff.
- **Gap:** response time per fan is not available without reading chats (see note above).

### Max — Revenue & Performance (Haiku)
- **Job:** revenue, forecasts, commissions, fan lists.
- **Tools:** `hq_revenue_summary` (any period, by type, by account, vs previous period), `hq_fan_segments` (VIP, high spender, repeat buyer, new subscriber, non-buyer, inactive spender, renewing soon), `hq_fan_list`, `hq_top_spenders`, `hq_commission_estimate`, `om_overview`, `om_transactions`, `om_subscriptions`, `hq_sync_status`.
- **Data:** hq-core syncs transactions every 30 min and subscriptions every 6 h, backfills 90 days on first run, rebuilds fan segments nightly.
- **Schedule:** 09:30 daily revenue → Creators & Staff; Monday 10:00 weekly fan lists.
- **Approval:** OnlyMonster label changes (not enabled until the label API is confirmed).

### Cara — Training (Grok)
- **Job:** Cara Academy practice chats, scoring, applicant tests, refreshers.
- **Tools:** `hq_training_scenario` (fan type to play, from the Daddybots scenario set), `hq_training_playbook` (the chat playbook used to grade), `hq_training_record` (write-only).
- **Schedule:** none (on demand). The HQ bot posts a weekly training report to Creators & Staff.

### Mia — Creator & Staff Management (Haiku)
- **Job:** onboarding, records, deadlines.
- **Tools:** staff and creator records, `hq_task_create/update`, `hq_tasks_list`.
- **Schedule:** 09:15 daily deadlines → Creators & Staff.

### Maya — Content & Vault (Haiku)
- **Job:** vault organisation, used/unused content, gaps, pricing ideas.
- **Tools:** `om_vault_folders`, `om_vault_media`, `om_vault_tags`, `hq_content_log` (mark used/price/notes), `hq_content_overview`.
- **Schedule:** Monday 11:00 content gaps → Creators & Staff.
- **Key permission:** OnlyMonster `media_uploader.manage` (hq-core only calls its GET endpoints).

### Sophie — Recruitment (Haiku)
- **Job:** source and qualify creators/staff, outreach (approved), interviews, hand applicants to Cara.
- **Tools:** `hq_recruit_add/update/list`, approvals for outreach.
- **Schedule:** 12:00 daily pipeline → Creators & Staff.
- **Gap:** CreatorsFinder link waits for its API address and key.

### Nova — Trends & Research (Haiku)
- **Job:** trends, competitors, formats, daily opportunities.
- **Tools:** `tw_search`, `tw_user`, `tw_user_tweets` (twitterapi.io), `hq_research_save/list`.
- **Schedule:** 11:00 daily opportunity report → Social & Production.

### Ruby — Creative Direction (Grok)
- **Job:** concepts, hooks, scripts, storyboards, briefs for Leo.
- **Tools:** `hq_brief_create/update/list`, `hq_research_list`, myreels MCP (trend videos, teasers) once logged in.

### Leo — Video Editing (Haiku)
- **Job:** edit long and short videos from briefs or Nyla's notes.
- **Tools:** `hq_video_job_create` (source URL + edit plan), `hq_video_job_status`, `hq_brief_list`, myreels MCP.
- **Engine:** leo-render: download, transcribe (API for long videos, local Whisper for short), silence removal, cuts, 9:16/16:9/1:1, burned or separate subtitles, loudness, previews and finals uploaded to the bucket.

### Luna — Publishing (Haiku)
- **Job:** captions, hashtags, calendar, publishing approved posts.
- **Tools:** `hq_calendar_add/update/list`, approvals; Composio X + Instagram to publish after approval.
- **Schedule:** 08:00 daily "today's posts" → Social & Production.

### Jade — Growth & Paid Ads (Haiku)
- **Job:** organic growth, ads, link tracking, ROI.
- **Tools:** `om_tracking_links`, `om_trial_links`, `hq_link_performance`, `hq_campaign_add/update/list`, approvals (`om.create_tracking_link`, `om.create_trial_link`).
- **Schedule:** Monday 12:00 link and campaign performance → Social & Production.

### Bella — Sales & PR (Haiku)
- **Job:** leads, pipeline, proposals, sponsorships.
- **Tools:** `hq_crm_add/update/list`, approvals for outreach; Composio Zoho Mail.
- **Schedule:** 10:30 daily follow-ups due → Sales & Business.

### Ella — Personal Assistant (Haiku)
- **Job:** calendar, reminders, email triage, admin.
- **Tools:** `hq_reminder_add/list/done`, approvals for sending email; Composio Zoho Mail + Calendar.
- **Schedule:** 08:30 daily agenda → Sales & Business.

### Oscar — Finance & Contracts (Haiku)
- **Job:** books, invoices, expenses, deadlines, contract drafts.
- **Tools:** `hq_expense_add/list`, `hq_invoice_add/update/list`, `hq_finance_summary` (revenue − expenses − commissions), `hq_document_save/list`.
- **Schedule:** 1st of the month 10:00 monthly finance → Sales & Business.

### Victor — Strategy (Grok)
- **Job:** growth strategy, pricing, new revenue streams.
- **Tools:** revenue and finance summaries, CRM summary, research list, usage.
- **Schedule:** Friday 16:00 weekly strategy note → Sales & Business.

### Penny Desk — Chatter Room (Haiku)
- **Job:** check-ins, handovers, quick help for chatters.
- **Tools:** check in/out, write and read handovers. Nothing else.

## Settings Nyla/Tez control (table `settings`)
`agency_commission_pct` (default 0), `hq_timezone` mirrors `HQ_TIMEZONE`. Change with SQL or ask Oscar/Max (they read, never write settings).
