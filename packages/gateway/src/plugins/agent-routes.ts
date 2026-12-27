import { Effect } from 'effect';
import { readJsonBody, RouteTier, type GatewayRouter, type RouteContext } from '../core/router.ts';
import { isRecord } from '../core/values.ts';
import { RUNTIME_INSTANCE_HEADER } from './gui-response.ts';
import { canonicalPluginDirectory, privateEngines, type AgentRegistry } from './agent-registry.ts';
import { privateEngineAvailable } from './agent-availability.ts';

const root = '/api/yuri/agent-plugins';
const reply = (data: unknown) => Response.json({ data }, { headers: { 'cache-control': 'no-store' } });
const problem = (status: number, code: string) => Response.json({ error: code }, { status });

export function attachAgentPlugins(router: GatewayRouter, registry: AgentRegistry, projects: () => Promise<readonly string[]>) {
  // Loopback by itself is not proof of a client identity. Include indirect executions
  // (scheduled tasks, script runners and permission replies) when a grant is active.
  router.use((ctx, next) => {
    const { auth, request, url } = ctx;
    if (request.method === 'GET' || request.method === 'HEAD' || !url.pathname.startsWith('/api/') ||
        !auth || !['loopback', 'none', 'url-token'].includes(auth.method)) return next(ctx);
    const denied = () => Effect.succeed(problem(403, 'PLUGIN_AUTH_REQUIRED'));
    if (registry.hasGrants && /\/(?:sessions?|permission|scripts|scheduled-tasks|instances)(?:\/|$)/.test(url.pathname)) return denied();
    if (request.method === 'POST' && /\/api\/session\/?$/.test(url.pathname)) {
      return Effect.flatMap(Effect.promise(() => request.clone().json().catch(() => null)),
        body => body?.privateOpenCode === true ? denied() : next(ctx));
    }
    return next(ctx);
  });
  const handle = async (ctx: RouteContext) => {
    const { auth, request, headers } = ctx;
    if (!auth?.authenticated || !['cookie', 'bearer', 'pairing'].includes(auth.method)) return problem(403, 'PLUGIN_AUTH_REQUIRED');
    const instance = headers.get(RUNTIME_INSTANCE_HEADER);
    if (instance && instance !== registry.instanceID) return problem(403, 'PLUGIN_INSTANCE_MISMATCH');
    const read = request.method === 'GET';
    if (!read && (!/^application\/json(?:;|$)/i.test(headers.get('content-type') ?? '') ||
        headers.get('sec-fetch-site') === 'cross-site')) return problem(403, 'PLUGIN_INVALID_ORIGIN');
    const body: unknown = read ? { directory: ctx.query.get('directory') } : await readJsonBody(request, 1024 * 1024);
    if (!isRecord(body) || typeof body.directory !== 'string') return problem(400, 'PLUGIN_DIRECTORY_REQUIRED');
    const directory = canonicalPluginDirectory(body.directory);
    const roots = await projects();
    if (!roots.some(candidate => {
      try { return canonicalPluginDirectory(candidate) === directory; } catch { return false; }
    })) return problem(403, 'PLUGIN_PROJECT_UNAVAILABLE');
    const inventory = async () => {
      const available = new Set<string>((await Promise.all(privateEngines.map(async engine =>
        await privateEngineAvailable(engine) ? engine : ''))).filter(Boolean));
      const data = registry.list(directory).map(row => ({ ...row, engines: row.engines.filter(engine => available.has(engine)) }));
      return { data, capabilities: { privateOpenCode: available.has('opencode') } };
    };
    if (read) return Response.json(await inventory(), { headers: { 'cache-control': 'no-store' } });
    const action = ctx.url.pathname.slice(root.length + 1);
    if (action === 'install') {
      const revision = registry.install(body.manifest, typeof body.revision === 'string' ? body.revision : undefined);
      return reply((await inventory()).data.find(item => item.revision === revision));
    }
    if (typeof body.id !== 'string' || typeof body.revision !== 'string') return problem(400, 'PLUGIN_REVISION_REQUIRED');
    if (action === 'uninstall') {
      registry.uninstall(body.id, body.revision);
      return reply({ removed: true });
    }
    if (action !== 'enable' || typeof body.enabled !== 'boolean') return problem(400, 'PLUGIN_INVALID_REQUEST');
    // Revocation must not wait for model discovery, network access or a healthy CLI.
    const row = (body.enabled ? (await inventory()).data : registry.list(directory)).find(item => item.id === body.id);
    if (!row || row.revision !== body.revision) return problem(409, 'PLUGIN_CONFLICT');
    if (body.enabled && !row.engines.length) return problem(409, 'PLUGIN_ENGINE_UNAVAILABLE');
    registry.enable(directory, body.id, body.revision, body.enabled, row.engines);
    return reply(body.enabled ? { ...row, enabled: true } : (await inventory()).data.find(item => item.id === body.id));
  };
  const handler = (ctx: RouteContext) => Effect.promise(() => handle(ctx).catch((error: unknown) => {
    const code = error instanceof Error && /^PLUGIN_[A-Z_]+$/.test(error.message) ? error.message : 'PLUGIN_INVALID_REQUEST';
    return problem(code.endsWith('CONFLICT') ? 409 : 400, code);
  }));
  router.get(root, handler, RouteTier.YURI_PLUGINS);
  for (const action of ['install', 'uninstall', 'enable']) router.post(`${root}/${action}`, handler, RouteTier.YURI_PLUGINS);
}
