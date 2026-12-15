#!/usr/bin/env bun
import { guard } from 'radashi';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCliHostUpdateAdapter } from './domains/ops/cli-update/adapter.ts';
import { resolveCliDataDir } from './domains/ops/cli-update/installation.ts';
import { startGatewayServer, type GatewayServerController } from './server.ts';

export function resolveDefaultStaticDistDir(entryUrl: string = import.meta.url): string | undefined {
  try {
    const here = path.dirname(fileURLToPath(entryUrl));
    const candidates = [
      path.resolve(here, '../dist'),
      path.resolve(here, '../../web/dist'),
    ];
    for (const dir of candidates) {
      if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
    }
    return candidates[0];
  } catch {
    return undefined;
  }
}

export function parseGatewayCliArgs(argv: string[], entryUrl: string = import.meta.url) {
  let port = Number(process.env.YURI_PORT || 3456);
  let host = process.env.YURI_HOST || '127.0.0.1';
  let uiPassword = process.env.YURI_UI_PASSWORD?.trim() || null;
  let apiOnly = process.env.YURI_API_ONLY === 'true';
  let staticDistDir = process.env.YURI_STATIC_DIST_DIR?.trim() || undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if ((arg === '--host' || arg === '-H') && argv[i + 1]) {
      host = argv[++i]!;
    } else if (arg === '--ui-password' && argv[i + 1]) {
      uiPassword = argv[++i]!;
    } else if (arg === '--api-only') {
      apiOnly = true;
    } else if (arg === '--static-dir' && argv[i + 1]) {
      staticDistDir = argv[++i]!;
    }
  }
  if (!apiOnly && !staticDistDir) {
    staticDistDir = resolveDefaultStaticDistDir(entryUrl);
  }
  return { port, host, uiPassword, apiOnly, staticDistDir };
}

export async function runGatewayCli(
  argv: string[] = process.argv.slice(2),
  entryUrl: string = import.meta.url,
): Promise<GatewayServerController> {
  const args = parseGatewayCliArgs(argv, entryUrl);
  let controller: GatewayServerController | undefined;
  controller = await startGatewayServer({
    hostUpdateAdapter: createCliHostUpdateAdapter({
      dataDir: resolveCliDataDir(),
      getPort: () => controller?.getPort() ?? args.port,
      shutdown: async () => {
        await controller?.stop({ exitProcess: true });
      },
    }),
    port: args.port,
    host: args.host,
    uiPassword: args.uiPassword,
    apiOnly: args.apiOnly,
    staticDistDir: args.staticDistDir,
    attachSignals: true,
    exitOnShutdown: true,
    messageQueueDispatchIntervalMs: 1_500,
  });

  const resolvedPort = controller.getPort();
  // Notify `yuri serve` daemon parent over Node/Bun IPC when spawned as a background daemon.
  if (typeof process.send === 'function' && typeof resolvedPort === 'number') {
    process.send({ type: 'yuri:ready', port: resolvedPort });
  }

  const runtimeEngine = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined' ? 'bun' : 'node';
  const ocPort = controller.getOpenCodePort();
  const ocLabel =
    controller.config.opencodeMode === 'shared-service'
      ? `shared-service${ocPort ? `:${ocPort}` : ''}`
      : 'builtin-in-process';
  console.log(
    `[yuri-gateway] listening on http://${controller.config.host}:${resolvedPort} ` +
      `(runtime=${runtimeEngine}+effect-v4, opencode=${ocLabel}, native=${controller.nativeEngineMode()})`,
  );
  return controller;
}

const isMain = (() => {
  return guard(() => Boolean(process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)))) ?? false;
})();

if (isMain) {
  void runGatewayCli(process.argv.slice(2), import.meta.url);
}
