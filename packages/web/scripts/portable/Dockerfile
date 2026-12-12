FROM node:24-bookworm AS build
ARG YURI_OPENCODE2_VERSION
ENV YURI_OPENCODE2_VERSION=$YURI_OPENCODE2_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g bun@1.3.14
WORKDIR /source
COPY . .
RUN node scripts/install-release-dependencies.mjs
RUN bun run build:web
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
