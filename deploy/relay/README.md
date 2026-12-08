# Relay deployment assets

> **Rust Native Relay (recommended):** For low-memory static binaries, Distroless Docker images, and zero-`nodejs_compat` Cloudflare Workers WASM, see [`packages/relay-native/`](../../packages/relay-native/README.md) and [`packages/relay-native/DOCUMENTATION.md`](../../packages/relay-native/DOCUMENTATION.md).

The Compose and Docker files in this directory target the legacy Node.js [`packages/relay-server`](../../packages/relay-server/README.md). Run Compose from the repository root with `--project-directory .`. This keeps the build context, local project name, `.env` lookup, and relative secret paths rooted at the same location as before these files moved here.

```sh
docker compose --project-directory . -f deploy/relay/docker-compose.relay.yml up -d --build
```

Public Layer 1 and Layer 1 + Push deployments use the two `*.remote.yml` files.
Their explicit `yuri-relay` project name and named volumes are unchanged.
Configuration and full commands: [Relay server guide](../../packages/relay-server/README.md).

CI builds `deploy/relay/Dockerfile.relay` with the repository root as its context.

Cloudflare Workers uses `packages/relay-native/wrangler.jsonc` (Rust WASM, recommended) or `packages/relay-server/wrangler.jsonc` (legacy Node compat). Neither deploys the APNs Push process. Local development, authentication, cost/transport limitations and public deployment commands are in [Rust Native Relay](../../packages/relay-native/README.md) and the [legacy Cloudflare Workers section](../../packages/relay-server/README.md#cloudflare-workers).
