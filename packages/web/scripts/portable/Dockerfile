FROM node:24-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g bun@1.3.14
WORKDIR /source
COPY package.json bun.lock ./
COPY patches/ patches/
COPY scripts/install-release-dependencies.mjs scripts/fix-deprecation.js scripts/
COPY packages/gateway/package.json packages/gateway/
COPY packages/nsh/package.json packages/nsh/
COPY packages/relay-native/package.json packages/relay-native/
COPY packages/ui/package.json packages/ui/
COPY packages/web/package.json packages/web/
RUN node scripts/install-release-dependencies.mjs
COPY LICENSE NOTICE ./
COPY packages/gateway/ packages/gateway/
COPY packages/ui/src/lib/assistant-avatar/recipe.ts packages/ui/src/lib/assistant-avatar/catalog.ts packages/ui/src/lib/assistant-avatar/
COPY packages/web/ packages/web/
RUN bun run build:web
# Refresh registry discovery per release without invalidating the dependency layer.
ARG RELEASE_RUN
ARG YURI_OPENCODE2_VERSION
RUN bun run pack:portable -- /out

FROM debian:bookworm-slim AS verify
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out /artifacts
COPY packages/web/scripts/portable/smoke.mjs /smoke.mjs
RUN tar -xzf /artifacts/yuri-*-linux-*64.tar.gz -C /opt \
    && mv /opt/yuri /opt/portable-host \
    && ! command -v node && ! command -v npm && ! command -v python3 && ! command -v g++ \
    && LD_LIBRARY_PATH=/opt/portable-host/runtime/lib /opt/portable-host/runtime/node /opt/portable-host/verify.mjs \
    && LD_LIBRARY_PATH=/opt/portable-host/runtime/lib /opt/portable-host/runtime/node /smoke.mjs /opt/portable-host
RUN tar -xzf /artifacts/yuri-*-slim.tar.gz -C /opt \
    && test ! -e /opt/yuri/bin/opencode \
    && export LD_LIBRARY_PATH=/opt/yuri/runtime/lib YURI_OPENCODE2_AUTO_INSTALL=0 \
    && /opt/yuri/runtime/node /opt/yuri/verify.mjs \
    && YURI_PORTABLE_SMOKE_PATH=/opt/portable-host/bin:/usr/bin:/bin /opt/yuri/runtime/node /smoke.mjs /opt/yuri

FROM scratch AS artifacts
COPY --from=verify /artifacts /
