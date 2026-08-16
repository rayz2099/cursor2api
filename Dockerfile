FROM oven/bun:1

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates bash \
  && curl -fsSL https://cursor.com/install | bash \
  && rm -rf /var/lib/apt/lists/*

ENV PATH="/root/.local/bin:${PATH}" \
    HOST=0.0.0.0 \
    PORT=3010 \
    WORKSPACE=/tmp \
    DEFAULT_MODEL=cursor-grok-4.6-high \
    AGENT_MODE=ask

WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
RUN bun install

EXPOSE 3010
CMD ["bun", "run", "src/index.ts"]
