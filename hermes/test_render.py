"""Renders every agent's Hermes profile with test tokens and checks each one.

Run: python3 hermes/test_render.py   (no network needed; hq-core is not running, so it also checks
that render falls back to agents.json defaults when hq-core is unreachable).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AGENTS = json.loads((ROOT / "agents.json").read_text())
SECRET = "s3cret"
CORE = "http://127.0.0.1:9"  # nothing listens here


def key(aid: str) -> str:
    return aid.upper().replace("-", "_")


def main() -> int:
    work = Path(tempfile.mkdtemp(prefix="hermes-render-"))
    opt = work / "opt"
    shutil.copytree(ROOT / "hermes", opt / "hermes")
    shutil.copy(ROOT / "agents.json", opt / "agents.json")
    script = (opt / "hermes" / "render.py").read_text().replace("/opt/nyla", str(opt))
    (opt / "hermes" / "render.py").write_text(script)

    env = {
        **os.environ,
        "HERMES_HOME": str(work / "data"),
        "HQ_CORE_URL": CORE,
        "HQ_SHARED_SECRET": SECRET,
        "NYLA_TG_ID": "111",
        "ADMIN_TG_ID": "222",
        "HQ_BOT_ID": "999",
        "CHATTER_TG_IDS": "501,502",
        "GROUP_EXEC_ID": "-1001",
        "GROUP_TEAM_ID": "-1002",
        "GROUP_SOCIAL_ID": "-1003",
        "GROUP_BUSINESS_ID": "-1004",
        "GROUP_CHATTERS_ID": "-1005",
        "COMPOSIO_MCP_URL_LUNA": "https://mcp.composio.test/luna",
        "MYREELS_MCP_URL": "https://myreels.test/mcp",
    }
    for i, a in enumerate(AGENTS["agents"]):
        env[f"TG_TOKEN_{key(a['id'])}"] = f"{7000 + i}:token{i}"

    out = subprocess.run([sys.executable, str(opt / "hermes" / "render.py")], env=env, capture_output=True, text=True)
    if out.returncode != 0:
        print(out.stdout, out.stderr)
        return 1

    failures: list[str] = []
    rows = []
    for a in AGENTS["agents"]:
        aid = a["id"]
        prof = work / "data" / "profiles" / aid
        def check(cond: bool, msg: str) -> None:
            if not cond:
                failures.append(f"{aid}: {msg}")
        try:
            cfg = json.loads((prof / "config.yaml").read_text())
        except Exception as exc:  # noqa: BLE001
            failures.append(f"{aid}: config.yaml not valid JSON/YAML ({exc})")
            continue
        dotenv = {k: v.strip().strip('"') for k, v in (line.split("=", 1) for line in (prof / ".env").read_text().splitlines() if "=" in line)}
        soul = (prof / "SOUL.md").read_text() if (prof / "SOUL.md").exists() else ""
        sched = json.loads((prof / "nyla_schedules.json").read_text())

        provider = cfg.get("model", {}).get("provider")
        check(provider == ("xai" if a["model"] == "grok" else "anthropic"), f"provider {provider} for model {a['model']}")
        mcp = cfg.get("mcp_servers", {}).get("hq", {})
        check(mcp.get("url") == f"{CORE}/mcp", "hq MCP url")
        expected = hmac.new(SECRET.encode(), f"mcp:{aid}".encode(), hashlib.sha256).hexdigest()
        check(mcp.get("headers", {}).get("Authorization") == f"Bearer {expected}", "MCP token")
        check(mcp.get("headers", {}).get("X-Agent") == aid, "X-Agent header")
        check(dotenv.get("TELEGRAM_BOT_TOKEN", "").startswith("70"), "bot token")
        llm_key = "XAI_BASE_URL" if a["model"] == "grok" else "ANTHROPIC_BASE_URL"
        check(dotenv.get(llm_key, "").startswith(f"{CORE}/llm/{aid}/"), f"{llm_key} goes through hq-core")
        check("sk-ant" not in (prof / ".env").read_text(), "no real Anthropic key in the profile")
        check(len(soul) > 400 and "Hard rules" in soul, "SOUL.md has the agent's role and the shared rules")
        check(cfg.get("timezone") == "Asia/Riyadh" or cfg.get("timezone"), "timezone set")
        tg = cfg.get("telegram", {})
        check(bool(tg), "telegram block")
        check(len(sched["schedules"]) == len(a.get("schedules", [])), "schedules rendered")
        if a.get("voice_notes"):
            check(cfg.get("stt", {}).get("provider") == "xai", "voice notes on")
        if aid == "luna":
            check("composio" in cfg.get("mcp_servers", {}), "Luna has Composio")
        if a.get("myreels"):
            check(cfg.get("mcp_servers", {}).get("myreels", {}).get("auth") == "oauth", "myreels via OAuth")
        if aid == "cara":
            allowed = dotenv.get("TELEGRAM_ALLOWED_USERS", "")
            check("501" in allowed, "chatters may DM Cara")
        if aid not in ("cara", "penny-desk"):
            check("501" not in dotenv.get("TELEGRAM_ALLOWED_USERS", ""), "chatters can't reach business agents")
        rows.append(f"{a['name']:<11} {provider:<9} mcp ok  telegram ok  schedules={len(sched['schedules'])}")

    print("\n".join(rows))
    if failures:
        print("\nFAILURES:\n" + "\n".join(failures))
        print("profiles kept in", work)
        return 1
    print(f"\nAll {len(rows)} profiles OK")
    shutil.rmtree(work, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
