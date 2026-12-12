import type { JsonValue, ScriptHandlerMap } from '../contract.ts';
import { guarded, parseTarget, requireArgCount, type ExecutionTarget } from './script-args.ts';

export interface RemoteHostRow {
  readonly name: string;
  readonly source?: string;
  readonly target: ExecutionTarget;
}

export interface RemoteHostCatalog {
  readonly hosts: ReadonlyArray<RemoteHostRow>;
  readonly failed?: ReadonlyArray<{ readonly hostId: string; readonly code: string }>;
  readonly complete?: boolean;
}

export interface HostsHandlerDeps {
  /** Authorized saved Hosts with their exact targets. Must never include credentials. */
  readonly listRemoteHosts: (input: { signal: AbortSignal }) => Promise<RemoteHostCatalog>;
}

export function makeHostsHandlers(deps: HostsHandlerDeps): ScriptHandlerMap {
  return {
    'hosts.list': async (args, ctx) => {
      requireArgCount(args, 0, 0, 'hosts.list()');
      const catalog = await guarded(() => deps.listRemoteHosts({ signal: ctx.signal }));
      // Whitelist fields so a service result can never leak connection details.
      const hosts = catalog.hosts.map((host) => {
        const target = parseTarget(host.target);
        return {
          name: String(host.name ?? ''),
          ...(typeof host.source === 'string' ? { source: host.source } : {}),
          target: target as unknown as JsonValue,
        };
      });
      const failed = (catalog.failed ?? []).map((entry) => ({ hostId: String(entry.hostId), code: String(entry.code) }));
      return { hosts, failed, complete: catalog.complete ?? failed.length === 0 } as JsonValue;
    },
  };
}
