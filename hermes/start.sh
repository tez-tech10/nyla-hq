#!/bin/sh
# Render every agent profile from agents.json + Railway variables, install their
# scheduled reports, then run one multiplexed Hermes gateway that serves all of them.
set -eu

PY="${HERMES_PYTHON:-python3}"
"$PY" /opt/nyla/hermes/render.py
"$PY" /opt/nyla/hermes/sync_cron.py || echo "[nyla-hq] cron sync skipped"

exec hermes gateway run
