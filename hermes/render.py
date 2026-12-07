"""Render one Hermes profile per Nyla HQ agent from agents.json + Railway variables.

Runs on every boot before the gateway starts. It rewrites config.yaml, .env,
SOUL.md and profile.yaml for each agent, and never touches memories/, sessions,
state.db or skills the agent created, so agent memory survives redeploys.

config.yaml is written as JSON, which is valid YAML, so no YAML library is needed.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import sys
from pathlib import Path

AGENTS_FILE = Path("/opt/nyla/agents.json")
SOULS_DIR = Path("/opt/nyla/hermes/souls")
HOME = Path(os.environ.get("HERMES_HOME", "/opt/data"))
PROFILES = HOME / "profiles"

# Built-in toolsets every agent gets in Telegram. Terminal, file, code, browser
# and computer use are deliberately absent: agents act only through hq-core.
BASE_TOOLSETS = ["clarify", "memory", "session_search", "todo", "cronjob", "vision"]
DISABLED_TOOLSETS = ["terminal", "file", "code_execution", "browser", "computer_use", "web", "search"]


def env(name: str, default: str | None = None, required: bool = False) -> str:
    value = os.environ.get(name, default)
    if required and not value:
        sys.exit(f"[nyla-hq] missing required variable {name}")
    return value or ""


def token_for(secret: str, purpose: str, agent_id: str) -> str:
    return hmac.new(secret.encode(), f"{purpose}:{agent_id}".encode(), hashlib.sha256).hexdigest()


def env_key(agent_id: str) -> str:
    return agent_id.upper().replace("-", "_")


def bot_id_from_token(token: str) -> str:
    return token.split(":", 1)[0] if ":" in token else ""


def ids(csv: str) -> list[str]:
    return [p.strip() for p in csv.split(",") if p.strip()]


def write(path: Path, text: str, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.chmod(tmp, mode)
    tmp.replace(path)


def dotenv(values: dict[str, str]) -> str:
    lines = []
    for key, value in values.items():
        if value == "":
            continue
        safe = str(value).replace("\\", "\\\\").replace('"', '\\"')
        lines.append(f'{key}="{safe}"')
    return "\n".join(lines) + "\n"


def fetch_internal(core: str, secret: str, path: str):
    """GET an hq-core internal endpoint; None if unreachable (render then uses agents.json defaults)."""
    import urllib.request

    req = urllib.request.Request(f"{core}{path}", headers={"x-hq-token": token_for(secret, "internal", "hermes")})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=5) as res:  # noqa: S310 - private network URL from config
                return json.loads(res.read().decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            if attempt == 2:
                print(f"[nyla-hq] {path} unavailable ({exc}); using agents.json defaults", flush=True)
    return None


def model_overrides(core: str, secret: str) -> dict:
    """Owner's /ai choices (haiku or grok per agent)."""
    data = fetch_internal(core, secret, "/internal/agent-models") or {}
    return {k: v for k, v in data.items() if v in ("haiku", "grok")}


def apply_schedule_overrides(schedules: list, overrides: list, agent_id: str) -> list:
    """Dashboard edits: a changed cron replaces the default; a disabled schedule is left out."""
    out = []
    for s in schedules:
        o = next((x for x in overrides if x.get("agent") == agent_id and x.get("schedule_id") == s["id"]), None)
        if o and o.get("enabled") is False:
            continue
        out.append({**s, "cron": (o or {}).get("cron") or s["cron"]})
    return out


def main() -> None:
    data = json.loads(AGENTS_FILE.read_text(encoding="utf-8"))
    groups: dict = data["groups"]

    secret = env("HQ_SHARED_SECRET", required=True)
    core = env("HQ_CORE_URL", "http://hq-core.railway.internal:8080").rstrip("/")
    haiku = env("HAIKU_MODEL", "claude-haiku-5-5")
    grok = env("GROK_MODEL", "grok-4.3")
    tz = env("HQ_TIMEZONE", "Asia/Riyadh")
    myreels_url = env("MYREELS_MCP_URL")
    nyla = env("NYLA_TG_ID", required=True)
    admin = env("ADMIN_TG_ID", required=True)
    hq_bot_id = env("HQ_BOT_ID")
    chatters = ids(env("CHATTER_TG_IDS", ""))
    atlas_bot_id = bot_id_from_token(env("TG_TOKEN_ATLAS", ""))

    group_ids = {key: env(g["env"]) for key, g in groups.items()}
    overrides = model_overrides(core, secret)
    sched_overrides = fetch_internal(core, secret, "/internal/schedules") or []

    # Default profile: only hosts the multiplexed gateway; it has no bot of its own.
    write(HOME / "config.yaml", json.dumps({"gateway": {"multiplex_profiles": True}}, indent=2), 0o644)

    rendered, skipped = [], []
    for agent in data["agents"]:
        aid = agent["id"]
        tg_token = env(f"TG_TOKEN_{env_key(aid)}")
        if not tg_token:
            skipped.append(aid)
            continue

        chats = [group_ids[g] for g in agent["groups"] if group_ids.get(g)]
        home_chat = group_ids.get(agent.get("home", ""), "")
        is_desk = bool(agent.get("chatter_room"))
        takes_chatter_dms = bool(agent.get("chatter_dm"))

        allowed_users = [nyla, admin] + [x for x in (hq_bot_id, atlas_bot_id) if x and x != bot_id_from_token(tg_token)]
        if takes_chatter_dms:
            allowed_users += chatters

        model_kind = overrides.get(aid) if agent.get("model_switchable") else None
        provider = "xai" if (model_kind or agent["model"]) == "grok" else "anthropic"
        model_id = grok if provider == "xai" else haiku
        proxy_token = token_for(secret, "proxy", aid)
        mcp_token = token_for(secret, "mcp", aid)

        toolsets = list(BASE_TOOLSETS) + list(agent.get("toolsets_extra", []))
        if agent.get("self_improve"):
            toolsets.append("skills")
        mcp_servers = {}
        if agent.get("tools"):
            toolsets.append("hq")
            mcp_servers["hq"] = {
                "url": f"{core}/mcp",
                "headers": {"Authorization": f"Bearer {mcp_token}", "X-Agent": aid},
            }
        # Nyla's connected accounts (X, Instagram, Zoho Mail/Calendar…) through Composio.
        # One MCP URL per agent so each only reaches the apps chosen for it in Composio.
        composio_url = env(f"COMPOSIO_MCP_URL_{env_key(aid)}")
        if composio_url:
            toolsets.append("composio")
            mcp_servers["composio"] = {"url": composio_url}
        # myreels (AI teaser/trend videos). OAuth: run `hermes -p <id> mcp login myreels` once.
        if agent.get("myreels") and myreels_url:
            toolsets.append("myreels")
            mcp_servers["myreels"] = {"url": myreels_url, "auth": "oauth"}

        telegram: dict = {
            "require_mention": True,
            "exclusive_bot_mentions": True,
            "bots_require_mention": True,
            "observe_unmentioned_group_messages": True,
            "allowed_chats": chats,
            "group_allowed_chats": chats if is_desk else [],
            "dm_policy": "allowlist" if takes_chatter_dms else "disabled",
            "unauthorized_dm_behavior": "ignore",
        }
        if not is_desk:
            # Field agents: only Nyla, Tez and the HQ/Atlas bots can wake them in groups.
            telegram["group_allowed_chats"] = chats
            telegram["group_allow_from"] = allowed_users
        if is_desk:
            telegram["mention_patterns"] = [r"(?i)\bhand ?over\b", r"(?i)^\s*check ?(in|out)\b", r"(?i)\bpenny\b"]
        if takes_chatter_dms and not chats:
            telegram.pop("allowed_chats")

        config = {
            "timezone": tz,
            **({"stt": {"enabled": True, "provider": "xai"}} if agent.get("voice_notes") else {}),
            "model": {"default": model_id, "provider": provider},
            "platform_toolsets": {"telegram": toolsets},
            "agent": {"disabled_toolsets": DISABLED_TOOLSETS},
            "terminal": {"backend": "local"},
            "memory": {
                "memory_enabled": True,
                "user_profile_enabled": True,
                "nudge_interval": 10 if agent.get("self_improve") else 0,
            },
            "skills": {"creation_nudge_interval": 15 if agent.get("self_improve") else 0},
            "telegram": telegram,
            "mcp_servers": mcp_servers,
        }

        dotenv_values = {
            "TELEGRAM_BOT_TOKEN": tg_token,
            "TELEGRAM_ALLOWED_USERS": ",".join(dict.fromkeys(u for u in allowed_users if u)),
            "TELEGRAM_ALLOW_BOTS": "mentions",
            "TELEGRAM_BOTS_REQUIRE_MENTION": "true",
            "TELEGRAM_HOME_CHANNEL": home_chat,
        }
        if provider == "anthropic":
            dotenv_values["ANTHROPIC_API_KEY"] = proxy_token
            dotenv_values["ANTHROPIC_BASE_URL"] = f"{core}/llm/{aid}/anthropic"
        else:
            dotenv_values["XAI_API_KEY"] = proxy_token
            dotenv_values["XAI_BASE_URL"] = f"{core}/llm/{aid}/xai/v1"
        if agent.get("voice_notes"):
            # Voice notes are transcribed with xAI through the same proxy (budget caps still apply).
            dotenv_values.setdefault("XAI_API_KEY", proxy_token)
            dotenv_values.setdefault("XAI_BASE_URL", f"{core}/llm/{aid}/xai/v1")

        soul_file = SOULS_DIR / f"{aid}.md"
        soul = soul_file.read_text(encoding="utf-8") if soul_file.exists() else f"# {agent['name']}\n\n{agent['role']}\n"
        shared = (SOULS_DIR / "_shared.md").read_text(encoding="utf-8") if (SOULS_DIR / "_shared.md").exists() else ""

        profile_dir = PROFILES / aid
        write(profile_dir / "config.yaml", json.dumps(config, indent=2), 0o600)
        write(profile_dir / ".env", dotenv(dotenv_values), 0o600)
        write(profile_dir / "SOUL.md", soul.rstrip() + "\n\n" + shared, 0o644)
        write(
            profile_dir / "profile.yaml",
            json.dumps({"title": f"{agent['name']} — {agent['title']}", "description": agent["role"]}, indent=2),
            0o644,
        )
        write(
            profile_dir / "nyla_schedules.json",
            json.dumps({"timezone": tz, "home_chat": home_chat, "schedules": apply_schedule_overrides(agent.get("schedules", []), sched_overrides, aid)}, indent=2),
            0o644,
        )
        rendered.append(aid)

    print(f"[nyla-hq] rendered profiles: {', '.join(rendered) or 'none'}")
    if skipped:
        print(f"[nyla-hq] skipped (no TG_TOKEN_*): {', '.join(skipped)}")


if __name__ == "__main__":
    main()
