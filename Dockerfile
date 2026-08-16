FROM oven/bun:1

# why: AgentService/Run 走 Python h2 BiDi bridge; 不再安装 cursor-agent CLI
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 python3-pip \
  && pip3 install --break-system-packages --no-cache-dir h2 \
  && rm -rf /var/lib/apt/lists/*

ENV HOST=0.0.0.0 \
    PORT=3010 \
    DEFAULT_MODEL=cursor-grok-4.6-high \
    CURSOR_CLIENT_VERSION=2026.08.11-e8db854 \
    PYTHON_BIN=python3 \
    XDG_CONFIG_HOME=/local/xdg-config

WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN bun install --production

EXPOSE 3010
CMD ["bun", "run", "src/index.ts"]
