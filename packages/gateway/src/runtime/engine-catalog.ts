import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Effect, Semaphore } from 'effect';
import { engines, externalTerminals, type Engine } from './agent-turn.ts';
import { terminalInstalled } from './drivers/terminal-command.ts';

interface Model { id: string; name: string }
interface Entry { id: string; name: string; available: boolean; models: Model[]; reason?: string }

const programs: Record<string, { name: string; command: string }> = {
  'claude-code': { name: 'Claude Code', command: 'claude' },
  codex: { name: 'Codex', command: 'codex' },
  pi: { name: 'pi', command: 'pi' },
  omp: { name: 'omp', command: 'omp' },
  amp: { name: 'Amp', command: 'amp' },
  devin: { name: 'Devin', command: 'devin' },
  antigravity: { name: 'Antigravity', command: 'agy' },
  grok: { name: 'Grok Build', command: 'grok' },
};

async function discover(engine: Engine, directory: string): Promise<Model[]> {
  if (engine === 'claude-code' || engine === 'codex' || engine === 'antigravity') {
    return (await import('./drivers/engine-models.ts')).listEngineModels(engine, directory);
  }
  // Some clients initialize project files on session/new or load local extensions even for a catalog query.
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-terminal-models-'));
  try {
    return await isolatedModels(engine, cwd);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

async function isolatedModels(engine: Engine, directory: string): Promise<Model[]> {
  switch (engine) {
    case 'pi': case 'omp':
      return (await import('./drivers/pi.ts')).listPiModels(engine, directory);
    case 'amp': case 'devin': case 'grok':
      return (await import('./drivers/terminal-cli.ts')).listTerminalModels(engine, directory);
    default: {
      const command = externalTerminals.get(engine);
      if (!command) throw new Error('Unknown engine');
      return (await import('./drivers/external-acp.ts')).listExternalAcpModels({ ...command, env: { PWD: directory } }, directory);
    }
  }
}

/** One catalog per Host. Concurrent pickers share discovery only within the same project. */
export function createEngineCatalog(defaultDirectory: string, list = discover, available = terminalInstalled) {
  const discovery = Semaphore.makeUnsafe(4);
  const pending = new Map<string, Promise<Entry>>();
  const recent = new Map<string, { entry: Entry; expires: number; size: number }>();
  let bytes = 0;
  async function probe(id: Engine, directory: string): Promise<Entry> {
    const { name, command } = externalTerminals.get(id) ?? programs[id]!;
    if (!await available(command)) return { id, name, available: false, reason: 'not_installed', models: [] };
    const models = new Map<string, Model>([['__default__', { id: '__default__', name: 'Default' }]]);
    try {
      for (const model of await list(id, directory)) {
        if (model.id?.trim() && !models.has(model.id)) models.set(model.id, { id: model.id, name: model.name || model.id });
      }
      return { id, name, available: true, models: [...models.values()] };
    } catch (error) {
      if (error instanceof Error && /not authenticated|authentication required|login required|api key is missing|sign in required/i.test(error.message)) {
        return { id, name, available: false, reason: 'authentication_required', models: [] };
      }
      return { id, name, available: true, reason: 'model_discovery_failed', models: [...models.values()] };
    }
  }
  function row(id: Engine, directory: string, refresh: boolean) {
    const key = JSON.stringify([id, directory]);
    const current = pending.get(key);
    if (current) return current;
    const cached = recent.get(key);
    if (!refresh && cached && cached.expires > Date.now()) return cached.entry;
    const result = Effect.runPromise(discovery.withPermits(1)(Effect.promise(() => probe(id, directory)))).then(entry => {
      if (entry.reason === 'model_discovery_failed' && cached?.entry.available) return { ...cached.entry, reason: entry.reason };
      if (cached && recent.delete(key)) bytes -= cached.size;
      const size = Buffer.byteLength(JSON.stringify(entry)) + Buffer.byteLength(key);
      if (size <= 2_000_000) {
        recent.set(key, { entry, expires: Date.now() + (entry.reason ? 5_000 : 60_000), size });
        bytes += size;
        while (recent.size > 128 || bytes > 4_000_000) {
          const oldest = recent.keys().next().value!;
          bytes -= recent.get(oldest)!.size;
          recent.delete(oldest);
        }
      }
      return entry;
    }).finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  }
  return async (request: Request) => {
    const query = new URL(request.url).searchParams;
    const directory = query.get('directory') || query.get('location[directory]') || defaultDirectory;
    if (!path.isAbsolute(directory) || directory.includes('\0')) return Response.json({ error: 'Invalid directory' }, { status: 400 });
    const requested = query.get('engine');
    const data: Entry[] = await Promise.all(engines.filter(id => !requested || requested === id)
      .map(id => row(id, path.normalize(directory), query.get('refresh') === '1')));
    if (!requested || requested === 'opencode') data.splice(5, 0, { id: 'opencode', name: 'OpenCode', available: true, models: [] });
    return Response.json({ data }, { headers: { 'cache-control': 'no-store' } });
  };
}
