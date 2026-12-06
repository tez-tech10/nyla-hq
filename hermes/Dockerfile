# Nyla HQ — Hermes gateway (all agents in one multiplexed process).
# Build context: repository root (see hermes/railway.json).
#
# Pin the image: set the HERMES_IMAGE build variable in Railway to a tag or
# digest (e.g. nousresearch/hermes-agent@sha256:...) after the first good deploy.
ARG HERMES_IMAGE=nousresearch/hermes-agent:latest
FROM ${HERMES_IMAGE}

USER root
COPY agents.json /opt/nyla/agents.json
COPY hermes/render.py /opt/nyla/hermes/render.py
COPY hermes/start.sh /opt/nyla/hermes/start.sh
COPY hermes/sync_cron.py /opt/nyla/hermes/sync_cron.py
COPY hermes/souls /opt/nyla/hermes/souls
RUN chmod 0755 /opt/nyla/hermes/start.sh && chmod -R a+rX /opt/nyla

# The official entrypoint (s6 + main-wrapper) stays in place. main-wrapper runs
# an executable CMD directly as the hermes user, with HERMES_HOME=/opt/data.
CMD [ "/opt/nyla/hermes/start.sh" ]
