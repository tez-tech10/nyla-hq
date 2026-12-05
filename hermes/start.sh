#!/bin/sh
# Render every agent profile from agents.json + Railway variables, then run
# one multiplexed Hermes gateway that serves all of them.
set -eu

PY="${HERMES_PYTHON:-python3}"
"$PY" /opt/nyla/hermes/render.py

exec hermes gateway run
