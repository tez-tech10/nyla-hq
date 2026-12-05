#!/usr/bin/env python3
"""
Nyla HQ — one-shot Telegram + Railway setup.

Run this ONCE on your own computer, logged in as your (Tez's) Telegram account. It:
  1. creates the 19 bots with @BotFather (names, usernames, privacy off, descriptions),
  2. creates the 5 groups and adds every bot as admin where it belongs,
  3. adds Nyla to her 4 groups (or prints invite links if her privacy settings block it),
  4. asks for the AI / OnlyMonster keys (hidden input),
  5. writes every variable into the Railway project "Nyla HQ" (hermes + hq-core).

It is safe to re-run: progress is saved in nyla_hq_setup_state.json and finished
steps are skipped. Delete that file and the .session file when everything works,
because together they hold your bot tokens and a login to your Telegram account.

Setup:
  pip install telethon==1.*  (Python 3.10+)
  Get api_id / api_hash at https://my.telegram.org -> API development tools.
  Get a Railway project token: Railway -> Nyla HQ -> Settings -> Tokens (environment: production).
  python scripts/setup_telegram.py
"""

from __future__ import annotations

import asyncio
import getpass
import json
import os
import random
import re
import sys
import urllib.request
from pathlib import Path

try:
    from telethon import TelegramClient, errors
    from telethon.tl.functions.channels import CreateChannelRequest, EditAdminRequest, InviteToChannelRequest
    from telethon.tl.functions.messages import ExportChatInviteRequest
    from telethon.tl.types import ChatAdminRights
except ImportError:
    sys.exit("Install Telethon first:  pip install telethon")

# ── Railway project created for Nyla HQ ──────────────────────────────────────
RAILWAY = {
    "project_id": "3102fa86-fce2-402d-bbc9-c4bc8a012848",
    "environment_id": "008ccd61-7ded-450d-ae54-3d0e18a6ae34",
    "hermes_service_id": "b1ce51fa-6c5e-418e-b2a7-d65865180ec3",
    "hq_core_service_id": "2053553d-b381-481e-898a-91c1449472c4",
    "api": "https://backboard.railway.com/graphql/v2",
}
WEBHOOK_URL = "https://hq-core-production.up.railway.app/webhooks/onlymonster"

STATE_FILE = Path("nyla_hq_setup_state.json")
SESSION = "nyla_hq_setup"

# id, display name, username base, short description, groups
BOTS = [
    ("atlas", "Atlas · Nyla HQ", "NylaHQ_Atlas", "Chief Operating Officer & Head of AI", ["exec", "team", "social", "business"]),
    ("audrey", "Audrey · Nyla HQ", "NylaHQ_Audrey", "Quality Control & Compliance", ["exec", "team", "social", "business"]),
    ("penny", "Penny · Nyla HQ", "NylaHQ_Penny", "Chatter Operations", ["team"]),
    ("max", "Max · Nyla HQ", "NylaHQ_Max", "Revenue & Performance", ["team"]),
    ("cara", "Cara · Nyla HQ Academy", "NylaHQ_Cara", "Training & Development — Cara Academy", ["team"]),
    ("mia", "Mia · Nyla HQ", "NylaHQ_Mia", "Creator & Staff Management", ["team"]),
    ("maya", "Maya · Nyla HQ", "NylaHQ_Maya", "Content & Vault Management", ["team"]),
    ("sophie", "Sophie · Nyla HQ", "NylaHQ_Sophie", "Recruitment & Talent Acquisition", ["team"]),
    ("nova", "Nova · Nyla HQ", "NylaHQ_Nova", "Trends & Research", ["social"]),
    ("ruby", "Ruby · Nyla HQ", "NylaHQ_Ruby", "Creative Direction", ["social"]),
    ("leo", "Leo · Nyla HQ", "NylaHQ_Leo", "Video Editing & Production", ["social"]),
    ("luna", "Luna · Nyla HQ", "NylaHQ_Luna", "Social Media Publishing", ["social"]),
    ("jade", "Jade · Nyla HQ", "NylaHQ_Jade", "Growth & Paid Advertising", ["social"]),
    ("bella", "Bella · Nyla HQ", "NylaHQ_Bella", "Sales, Brand Partnerships & PR", ["business"]),
    ("ella", "Ella · Nyla HQ", "NylaHQ_Ella", "Executive & Personal Assistance", ["business"]),
    ("oscar", "Oscar · Nyla HQ", "NylaHQ_Oscar", "Finance, Administration & Contracts", ["business"]),
    ("victor", "Victor · Nyla HQ", "NylaHQ_Victor", "Business Strategy & Expansion", ["business"]),
    ("penny-desk", "Penny Desk · Chatter Room", "NylaHQ_PennyDesk", "Chatter Room desk: check-ins and handovers", ["chatters"]),
    ("hq", "Nyla HQ", "NylaHQ_HQ", "Routes Nyla's questions to the right agents and handles approvals", ["exec", "team", "social", "business"]),
]

GROUPS = {
    "exec": ("Nyla HQ — Executive", "GROUP_EXEC_ID", "Big questions, approvals and the daily briefing."),
    "team": ("Nyla HQ — Creators & Staff", "GROUP_TEAM_ID", "Chatter ops, revenue, creators, vault and recruiting."),
    "social": ("Nyla HQ — Social & Production", "GROUP_SOCIAL_ID", "Trends, creative, video, posting and ads."),
    "business": ("Nyla HQ — Sales & Business", "GROUP_BUSINESS_ID", "Sales, admin, finance and strategy."),
    "chatters": ("Chatter Room", "GROUP_CHATTERS_ID", "Shifts, check-ins and handovers for the chat team."),
}
NYLA_GROUPS = ["exec", "team", "social", "business", "chatters"]

TOKEN_RE = re.compile(r"(\d{6,}:[A-Za-z0-9_-]{30,})")


# ── state ────────────────────────────────────────────────────────────────────
def load_state() -> dict:
    if STATE_FILE.exists():
        return json.loads(STATE_FILE.read_text())
    return {"bots": {}, "groups": {}, "members": {}}


def save_state(state: dict) -> None:
    STATE_FILE.write_text(json.dumps(state, indent=2))
    try:
        os.chmod(STATE_FILE, 0o600)
    except OSError:
        pass


def env_key(agent_id: str) -> str:
    return agent_id.upper().replace("-", "_")


# ── BotFather ────────────────────────────────────────────────────────────────
class BotFather:
    def __init__(self, client: TelegramClient):
        self.client = client

    async def say(self, conv, text: str) -> str:
        await conv.send_message(text)
        reply = await conv.get_response()
        body = reply.raw_text or ""
        wait = re.search(r"try again in (\d+) seconds", body, re.I)
        if wait:
            secs = int(wait.group(1)) + 5
            print(f"   BotFather asks to wait {secs}s…")
            await asyncio.sleep(secs)
            return await self.say(conv, text)
        return body

    async def create(self, name: str, base: str) -> tuple[str, str]:
        candidates = [f"{base}_bot", f"{base}Bot", f"{base}2_bot", f"{base}_26_bot"] + [
            f"{base}{random.randint(100, 999)}_bot" for _ in range(4)
        ]
        async with self.client.conversation("BotFather", timeout=60) as conv:
            await self.say(conv, "/cancel")
            body = await self.say(conv, "/newbot")
            if "20 bots" in body or "cannot do" in body.lower():
                raise SystemExit(
                    "BotFather says this account already has the maximum number of bots (20).\n"
                    "Delete old bots you no longer use (/deletebot) or run this script from a second Telegram account."
                )
            await self.say(conv, name)
            for username in candidates:
                body = await self.say(conv, username)
                token = TOKEN_RE.search(body)
                if token:
                    return username, token.group(1)
                print(f"   {username} not available, trying another…")
            raise SystemExit(f"Could not find a free username for {name}. Last BotFather reply:\n{body}")

    async def setting(self, command: str, username: str, value: str) -> None:
        async with self.client.conversation("BotFather", timeout=60) as conv:
            await self.say(conv, "/cancel")
            await self.say(conv, command)
            await self.say(conv, f"@{username}")
            await self.say(conv, value)


# ── Railway ──────────────────────────────────────────────────────────────────
def railway_upsert(token: str, service_id: str, variables: dict[str, str]) -> None:
    query = """mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }"""
    payload = {
        "query": query,
        "variables": {
            "input": {
                "projectId": RAILWAY["project_id"],
                "environmentId": RAILWAY["environment_id"],
                "serviceId": service_id,
                "variables": variables,
                "skipDeploys": True,
            }
        },
    }
    last_error = None
    for header in ("Project-Access-Token", "Authorization"):
        value = token if header == "Project-Access-Token" else f"Bearer {token}"
        req = urllib.request.Request(
            RAILWAY["api"],
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json", header: value},
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                data = json.loads(res.read())
            if not data.get("errors"):
                return
            last_error = data["errors"]
        except Exception as exc:  # noqa: BLE001
            last_error = exc
    raise RuntimeError(f"Railway API refused the update: {last_error}")


def write_env_files(hermes: dict, core: dict) -> None:
    for name, values in (("hermes.env", hermes), ("hq-core.env", core)):
        Path(name).write_text("".join(f"{k}={v}\n" for k, v in values.items()))
        os.chmod(name, 0o600)
    print("   Wrote hermes.env and hq-core.env — paste them into each service's Raw Editor in Railway, then delete them.")


# ── main ─────────────────────────────────────────────────────────────────────
async def main() -> None:
    state = load_state()
    print("Nyla HQ setup\n")
    api_id = state.get("api_id") or int(input("Telegram api_id (my.telegram.org): ").strip())
    api_hash = state.get("api_hash") or input("Telegram api_hash: ").strip()
    state.update(api_id=api_id, api_hash=api_hash)
    save_state(state)

    client = TelegramClient(SESSION, api_id, api_hash)
    await client.start()  # asks for your phone number, login code and 2FA password the first time
    me = await client.get_me()
    state["admin_id"] = str(me.id)
    print(f"Logged in as {me.first_name} (id {me.id})\n")

    if "nyla_id" not in state:
        handle = input("Nyla's Telegram @username (or her numeric id): ").strip().lstrip("@")
        nyla = await client.get_entity(int(handle) if handle.isdigit() else handle)
        state["nyla_id"] = str(nyla.id)
        state["nyla_handle"] = handle
        save_state(state)

    # 1. Bots
    bf = BotFather(client)
    print("Step 1/4 — bots")
    for agent_id, name, base, description, _ in BOTS:
        bot = state["bots"].get(agent_id, {})
        if not bot.get("token"):
            print(f" • creating {name}")
            username, token = await bf.create(name, base)
            bot = {"username": username, "token": token}
            state["bots"][agent_id] = bot
            save_state(state)
        if not bot.get("configured"):
            print(f" • configuring @{bot['username']}")
            await bf.setting("/setprivacy", bot["username"], "Disable")
            await bf.setting("/setdescription", bot["username"], f"{name} — {description}. Part of Nyla HQ.")
            await bf.setting("/setabouttext", bot["username"], description[:120])
            bot["configured"] = True
            save_state(state)
    print("   all 19 bots ready\n")

    # 2. Groups
    print("Step 2/4 — groups")
    rights = ChatAdminRights(delete_messages=True, pin_messages=True, invite_users=True, other=True)
    for key, (title, _env, about) in GROUPS.items():
        group = state["groups"].get(key)
        if not group:
            print(f" • creating {title}")
            result = await client(CreateChannelRequest(title=title, about=about, megagroup=True))
            channel = result.chats[0]
            group = {"id": channel.id, "chat_id": f"-100{channel.id}", "title": title}
            state["groups"][key] = group
            save_state(state)
        channel = await client.get_entity(int(group["chat_id"]))
        for agent_id, _name, _base, _desc, groups in BOTS:
            if key not in groups:
                continue
            member_key = f"{key}:{agent_id}"
            if state["members"].get(member_key):
                continue
            username = state["bots"][agent_id]["username"]
            bot_entity = await client.get_entity(username)
            try:
                await client(InviteToChannelRequest(channel, [bot_entity]))
            except errors.RPCError:
                pass  # EditAdminRequest also adds the bot
            await client(EditAdminRequest(channel, bot_entity, rights, rank=_name.split(" ·")[0][:16]))
            state["members"][member_key] = True
            save_state(state)
            await asyncio.sleep(1.5)
        print(f"   {title}: bots added")
    print()

    # 3. Nyla
    print("Step 3/4 — adding Nyla")
    nyla = await client.get_entity(int(state["nyla_id"]))
    links = {}
    for key in NYLA_GROUPS:
        member_key = f"{key}:nyla"
        channel = await client.get_entity(int(state["groups"][key]["chat_id"]))
        if not state["members"].get(member_key):
            try:
                await client(InviteToChannelRequest(channel, [nyla]))
                admin = ChatAdminRights(delete_messages=True, pin_messages=True, invite_users=True, ban_users=True, other=True)
                await client(EditAdminRequest(channel, nyla, admin, rank="Boss"))
                state["members"][member_key] = True
                save_state(state)
            except errors.RPCError as exc:
                invite = await client(ExportChatInviteRequest(channel))
                links[GROUPS[key][0]] = invite.link
                print(f"   could not add Nyla directly to {GROUPS[key][0]} ({exc.__class__.__name__}); invite link below")
    chatter_link = (await client(ExportChatInviteRequest(await client.get_entity(int(state["groups"]["chatters"]["chat_id"]))))).link
    state["chatter_room_link"] = chatter_link
    save_state(state)
    print("   done\n")

    # 4. Railway
    print("Step 4/4 — Railway variables")
    print("Leave a key empty to skip it for now; you can re-run the script later to add it.")
    secrets = state.setdefault("secrets_set", {})
    anthropic = getpass.getpass("ANTHROPIC_API_KEY (hidden): ").strip()
    xai = getpass.getpass("XAI_API_KEY (hidden): ").strip()
    om_token = getpass.getpass("OM_API_TOKEN — OnlyMonster key (hidden): ").strip()
    print(f"OnlyMonster webhook URL to create in OnlyMonster → API → Webhooks:\n   {WEBHOOK_URL}")
    om_secret = getpass.getpass("OM_WEBHOOK_SECRET (hidden, empty if not created yet): ").strip()

    groups_env = {GROUPS[k][1]: state["groups"][k]["chat_id"] for k in GROUPS}
    people = {"NYLA_TG_ID": state["nyla_id"], "ADMIN_TG_ID": state["admin_id"]}
    hq = state["bots"]["hq"]

    hermes_vars = {**people, **groups_env, "HQ_BOT_ID": hq["token"].split(":")[0], "CHATTER_TG_IDS": ""}
    for agent_id, *_ in BOTS:
        if agent_id != "hq":
            hermes_vars[f"TG_TOKEN_{env_key(agent_id)}"] = state["bots"][agent_id]["token"]

    core_vars = {
        **people,
        **groups_env,
        "TG_HQ_TOKEN": hq["token"],
        "BOT_USERNAMES": json.dumps({a: state["bots"][a]["username"] for a, *_ in BOTS if a != "hq"}),
    }
    for name, value in (("ANTHROPIC_API_KEY", anthropic), ("XAI_API_KEY", xai), ("OM_API_TOKEN", om_token), ("OM_WEBHOOK_SECRET", om_secret)):
        if value:
            core_vars[name] = value
            secrets[name] = True

    rail_token = getpass.getpass("Railway project token (hidden): ").strip()
    try:
        railway_upsert(rail_token, RAILWAY["hermes_service_id"], hermes_vars)
        railway_upsert(rail_token, RAILWAY["hq_core_service_id"], core_vars)
        print("   Railway variables saved for hermes and hq-core.")
    except Exception as exc:  # noqa: BLE001
        print(f"   Railway API failed: {exc}")
        write_env_files(hermes_vars, core_vars)
    save_state(state)

    # Summary
    print("\n──────── Done ────────")
    for agent_id, name, *_ in BOTS:
        print(f"  {name:<28} @{state['bots'][agent_id]['username']}")
    print(f"\nChatter Room invite link (send to chatters): {chatter_link}")
    for title, link in links.items():
        print(f"Nyla's invite link for {title}: {link}")
    missing = [k for k in ("ANTHROPIC_API_KEY", "XAI_API_KEY", "OM_API_TOKEN", "OM_WEBHOOK_SECRET") if not secrets.get(k)]
    if missing:
        print(f"\nStill to add (re-run the script or set them in Railway): {', '.join(missing)}")
    print(
        "\nLast manual step: in @BotFather open the HQ bot "
        f"(@{hq['username']}) → Bot Settings and switch on Bot-to-Bot Communication Mode "
        "(also do Atlas to be safe). Then tell Claude it's done so the services get deployed.\n"
        "When everything works, delete nyla_hq_setup_state.json and nyla_hq_setup.session."
    )
    await client.disconnect()


if __name__ == "__main__":
    asyncio.run(main())
