# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0 AS base
WORKDIR /app

FROM base AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY patches ./patches
COPY packages/ui/package.json ./packages/ui/
COPY packages/web/package.json ./packages/web/
COPY packages/electron/package.json ./packages/electron/
COPY packages/vscode/package.json ./packages/vscode/
# patchedDependencies apply at install-time (need patches/ present).
# --ignore-scripts skips postinstall only; bun still applies package patches.
RUN bun install --frozen-lockfile --ignore-scripts

FROM deps AS builder
WORKDIR /app
COPY . .
RUN bun run build:web

FROM oven/bun:1.5.0 AS runtime
WORKDIR /home/yuri

RUN apt-get update && apt-get install -y --no-install-recommends \
  bash \
  ca-certificates \
  git \
  less \
  nodejs \
  npm \
  openssh-client \
  python3 \
  && rm -rf /var/lib/apt/lists/*

# Replace the base image's 'bun' user (UID 1000) with 'yuri'
# so mounted volumes with 1000:1000 ownership work correctly.
RUN userdel bun \
  && groupadd -g 1000 yuri \
  && useradd -u 1000 -g 1000 -m -s /bin/bash yuri \
  && chown -R yuri:yuri /home/yuri

# Switch to yuri user
USER yuri

ENV NPM_CONFIG_PREFIX=/home/yuri/.npm-global
ENV PATH=${NPM_CONFIG_PREFIX}/bin:${PATH}

RUN npm config set prefix /home/yuri/.npm-global && mkdir -p /home/yuri/.npm-global && \
  mkdir -p /home/yuri/.local /home/yuri/.config /home/yuri/.ssh && \
  npm install -g opencode-ai

ENV NODE_ENV=production

COPY scripts/docker-entrypoint.sh /home/yuri/yuri-entrypoint.sh

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/web/node_modules ./packages/web/node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/packages/web/package.json ./packages/web/package.json
COPY --from=builder /app/packages/web/bin ./packages/web/bin
COPY --from=builder /app/packages/web/server ./packages/web/server
COPY --from=builder /app/packages/web/dist ./packages/web/dist

EXPOSE 3000

ENTRYPOINT ["sh", "/home/yuri/yuri-entrypoint.sh"]
