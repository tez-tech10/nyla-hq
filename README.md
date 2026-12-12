# Nyla HQ

AI staff for Nyla Green's business: 17 agents plus a Chatter Room desk, working in Telegram groups, built on [Hermes Agent](https://github.com/NousResearch/hermes-agent) and running on Railway.

## How it fits together

| Service | Folder | What it does |
| --- | --- | --- |
| `hermes` | `hermes/` | One multiplexed Hermes gateway serving every agent profile. Profiles are rendered at boot from `agents.json` + Railway variables. |
| `hq-core` | `hq-core/` | TypeScript service: LLM proxy (holds the real Anthropic/xAI keys, logs cost, enforces daily caps), MCP tools (OnlyMonster read tools + HQ database tools, scoped per agent), HQ Telegram bot (routes Nyla's questions, records rounds, approvals), OnlyMonster webhooks. |
| `leo-render` | `leo-render/` | Leo's video engine: takes jobs from the `video_jobs` queue, downloads, transcribes (Deepgram/OpenAI, or local Whisper for short clips), cuts silences and chosen ranges, reframes (9:16, 16:9, 1:1, 4:5), burns subtitles and titles, normalises loudness, uploads to a Railway bucket. |
| Postgres | — | Shared state. Schema in `hq-core/migrations/`, applied automatically on boot. |

`agents.json` is the single source of truth for agents: model, groups, tools, daily budget and scheduled reports. Every tool lives in `hq-core/src/tools/` (one module per area); [docs/agents.md](docs/agents.md) explains what each agent does with them. `hermes/souls/` holds each agent's SOUL.md; `_shared.md` is appended to all of them.

## Safety model

- Agents never see real secrets. Their API keys are per-agent proxy tokens; their MCP tokens only unlock the tools listed for them.
- No tool can message fans, send mass messages, or touch payouts. OnlyMonster writes (tracking/trial links) only run after Nyla or Tez taps Approve.
- Chatters only reach Penny Desk (Chatter Room) and Cara (training DMs). Neither has revenue or fan data.

## Run tests

```bash
cd hq-core && npm install && npm test
# with a throwaway Postgres, also runs every database tool end to end:
TEST_DATABASE_URL=postgres://postgres@localhost/nyla_it \
TEST_MCP_DATABASE_URL=postgres://postgres@localhost/nyla_it_mcp \
TEST_PROXY_DATABASE_URL=postgres://postgres@localhost/nyla_it_proxy npm test
# every agent's hermes profile (no network needed)
python3 ../hermes/test_render.py
cd ../leo-render && npm install && npm test
npx tsx test/e2e.local.ts   # real ffmpeg render of a generated clip (needs ffmpeg)
```

Setup and day-to-day operations: see [docs/runbook.md](docs/runbook.md).
