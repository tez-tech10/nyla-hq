# Nyla HQ

AI staff for Nyla Green's business: 17 agents plus a Chatter Room desk, working in Telegram groups, built on [Hermes Agent](https://github.com/NousResearch/hermes-agent) and running on Railway.

## How it fits together

| Service | Folder | What it does |
| --- | --- | --- |
| `hermes` | `hermes/` | One multiplexed Hermes gateway serving every agent profile. Profiles are rendered at boot from `agents.json` + Railway variables. |
| `hq-core` | `hq-core/` | TypeScript service: LLM proxy (holds the real Anthropic/xAI keys, logs cost, enforces daily caps), MCP tools (OnlyMonster read tools + HQ database tools, scoped per agent), HQ Telegram bot (routes Nyla's questions, records rounds, approvals), OnlyMonster webhooks. |
| Postgres | — | Shared state. Schema in `hq-core/migrations/`, applied automatically on boot. |

`agents.json` is the single source of truth for agents: model, groups, tools, daily budget. `hermes/souls/` holds each agent's SOUL.md; `_shared.md` is appended to all of them.

## Safety model

- Agents never see real secrets. Their API keys are per-agent proxy tokens; their MCP tokens only unlock the tools listed for them.
- No tool can message fans, send mass messages, or touch payouts. OnlyMonster writes (tracking/trial links) only run after Nyla or Tez taps Approve.
- Chatters only reach Penny Desk (Chatter Room) and Cara (training DMs). Neither has revenue or fan data.

## Run tests

```bash
cd hq-core && npm install && npm test
```

Setup and day-to-day operations: see [docs/runbook.md](docs/runbook.md).
