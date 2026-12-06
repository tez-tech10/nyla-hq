"""Install each agent's scheduled jobs (agents.json "schedules") into its Hermes cron store.

render.py writes profiles/<id>/nyla_schedules.json; this script turns those into Hermes cron
jobs using Hermes's own job API, so ids, next run times and locking are Hermes's business.
Jobs it owns are named "hq:<schedule id>". It creates missing ones, updates changed ones and
removes ones no longer in agents.json. Jobs an agent or Nyla created themselves are untouched.

Never fatal: if the Hermes cron API differs from what this expects, it logs and the gateway
still starts (scheduled reports just won't run until fixed).
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

HOME = Path(os.environ.get("HERMES_HOME", "/opt/data"))
PROFILES = HOME / "profiles"
PREFIX = "hq:"


def log(msg: str) -> None:
    print(f"[nyla-hq cron] {msg}", flush=True)


def sync_profile(profile_dir: Path, jobs_api) -> str:
    spec = json.loads((profile_dir / "nyla_schedules.json").read_text(encoding="utf-8"))
    tz = spec.get("timezone") or None
    home_chat = spec.get("home_chat") or ""
    wanted = {f"{PREFIX}{s['id']}": s for s in spec.get("schedules", [])}

    token = jobs_api.set_home(profile_dir)
    try:
        with jobs_api.use_cron_store(profile_dir):
            existing = {j.get("name"): j for j in jobs_api.load_jobs() if str(j.get("name", "")).startswith(PREFIX)}
            created = updated = removed = 0
            for name, s in wanted.items():
                deliver = f"telegram:{home_chat}" if home_chat else "local"
                job = existing.get(name)
                if job is None:
                    jobs_api.create_job(prompt=s["prompt"], schedule=s["cron"], name=name, deliver=deliver, timezone=tz)
                    created += 1
                    continue
                current_expr = (job.get("schedule") or {}).get("expr")
                if job.get("prompt") != s["prompt"] or current_expr != s["cron"] or job.get("deliver") != deliver or job.get("timezone") != tz:
                    jobs_api.update_job(job["id"], {"prompt": s["prompt"], "schedule": s["cron"], "deliver": deliver, "timezone": tz})
                    updated += 1
            for name, job in existing.items():
                if name not in wanted:
                    jobs_api.remove_job(job["id"])
                    removed += 1
            return f"{profile_dir.name}: +{created} ~{updated} -{removed}"
    finally:
        jobs_api.reset_home(token)


class JobsApi:
    def __init__(self) -> None:
        for candidate in (os.environ.get("HERMES_SRC_DIR", ""), "/opt/hermes"):
            if candidate and Path(candidate, "cron").is_dir() and candidate not in sys.path:
                sys.path.insert(0, candidate)
        from cron import jobs  # type: ignore
        import hermes_constants  # type: ignore

        self.load_jobs = jobs.load_jobs
        self.create_job = jobs.create_job
        self.update_job = jobs.update_job
        self.remove_job = jobs.remove_job
        self.use_cron_store = jobs.use_cron_store
        self._set = getattr(hermes_constants, "set_hermes_home_override", None)
        self._reset = getattr(hermes_constants, "reset_hermes_home_override", None)

    def set_home(self, path: Path):
        return self._set(str(path)) if self._set else None

    def reset_home(self, token) -> None:
        if self._reset and token is not None:
            self._reset(token)


def main() -> None:
    try:
        api = JobsApi()
    except Exception as exc:  # noqa: BLE001
        log(f"Hermes cron API not importable ({exc}); scheduled reports are not installed.")
        return
    results = []
    for profile_dir in sorted(PROFILES.glob("*/nyla_schedules.json")):
        try:
            results.append(sync_profile(profile_dir.parent, api))
        except Exception as exc:  # noqa: BLE001
            log(f"{profile_dir.parent.name}: failed ({exc})")
    log("; ".join(results) or "no profiles")


if __name__ == "__main__":
    main()
    sys.exit(0)
