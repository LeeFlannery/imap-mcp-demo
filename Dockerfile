FROM astral/uv:0.11 AS uv

# Ubuntu 24.04 carries Dovecot 2.3 and Python 3.12. Dovecot 2.4 needs a
# different config format.
FROM ubuntu:24.04 AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3

# imap-mcp is installed from its git repository, so only the build needs git.
FROM base AS build
RUN apt-get install -y --no-install-recommends git
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /srv/demo
COPY pyproject.toml uv.lock ./
RUN UV_PYTHON=/usr/bin/python3 uv sync --locked --no-dev --no-cache

FROM base
RUN apt-get install -y --no-install-recommends dovecot-imapd openssl \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --home-dir /srv/demo --shell /usr/sbin/nologin demo
WORKDIR /srv/demo
COPY --from=build /srv/demo/.venv .venv
COPY . .
RUN chown demo:demo /srv/demo
USER demo
ENV PATH=/srv/demo/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    IMAP_MCP_ACCOUNTS=/srv/demo/accounts.demo.toml
EXPOSE 10000
CMD ["/srv/demo/start.sh"]
