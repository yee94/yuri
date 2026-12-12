import { resolveDefaultStaticDistDir, runGatewayCli } from './cli.ts';
import {
  startGatewayServer,
  type GatewayServerController,
  type StartGatewayServerOptions,
} from './server.ts';

let activeController: GatewayServerController | null = null;

/**
 * Primary entrypoint for the published `@yuriai/web` package and desktop hosts.
 * Defaults `staticDistDir` to the sibling Vite `dist/` directory when serving UI assets.
 */
export async function startWebUiServer(
  options: StartGatewayServerOptions = {},
): Promise<GatewayServerController> {
  const staticDistDir =
    options.apiOnly || options.staticDistDir
      ? options.staticDistDir
      : resolveDefaultStaticDistDir(import.meta.url);
  const controller = await startGatewayServer({
    ...options,
    staticDistDir,
  });
  activeController = controller;
  return controller;
}

export async function mintOutsideFileGrant(
  targetPath: string,
  scopes?: Array<'stat' | 'read' | 'raw'>,
): Promise<{ path: string; outsideFileGrant: string; expiresAt: number }> {
  if (!activeController) {
    throw new Error('Gateway server is not running; cannot mint outside file grant');
  }
  return activeController.mintOutsideFileGrant(targetPath, scopes);
}

export { createCliHostUpdateAdapter } from './domains/ops/cli-update/adapter.ts';
export { resolveCliDataDir } from './domains/ops/cli-update/installation.ts';
export { startGatewayServer, runGatewayCli, type GatewayServerController, type StartGatewayServerOptions };
