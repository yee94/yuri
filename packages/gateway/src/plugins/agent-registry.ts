import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SqliteDb } from '../core/sqlite.ts';
import { isRecord } from '../core/values.ts';
import type { AgentExtensions, AgentHookEvent, AgentHookName, AgentPlugin, AgentPluginScope, PluginMethod } from './agent-contract.ts';
import { assertAgentPlugin, assertPluginValue, parseAgentPackage } from './agent-package.ts';

type Source = 'builtin' | 'native' | 'installed';
type Entry = { plugin: AgentPlugin; source: Source; revision: string };
type Grant = { id: string; revision: string; nonce: string; engines: string[] };
type Lease = { controller: AbortController; directory: string; ids: Set<string> };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message: string): never => { throw new Error(message); };
export const privateEngines = ['codex', 'claude-code', 'pi', 'opencode'] as const;
const supported = new Set<string>(privateEngines);
const skillTool = 'yuri_skill_load';
const supportsChannel = (engine: string, channel: string) => channel === 'context' ||
  (channel === 'system' && ['claude-code', 'pi', 'opencode'].includes(engine)) ||
  (channel === 'developer' && engine === 'codex');

export function canonicalPluginDirectory(directory: string) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('PLUGIN_DIRECTORY_REQUIRED');
  const root = fs.realpathSync(directory);
  if (!fs.statSync(root).isDirectory()) throw new Error('PLUGIN_DIRECTORY_REQUIRED');
  return root;
}

function validateChannels(plugin: AgentPlugin, engine: string) {
  if (!supported.has(engine)) fail('PLUGIN_ENGINE_UNSUPPORTED');
  for (const part of plugin.instructions ?? []) {
    if (part.required && !supportsChannel(engine, part.channel)) fail('PLUGIN_INSTRUCTION_UNSUPPORTED');
  }
}

/** One registry per execution instance. Only declarations are deserialized from disk. */
export class AgentRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly leases = new Set<Lease>();
  private readonly grants = new Map<string, Map<string, Grant>>();
  private closed = false;
  private projects?: () => Promise<readonly string[]>;
  private startup?: Promise<void>;
  private releaseStartup?: () => void;
  get hasGrants() { return this.grants.size > 0; }
  constructor(private readonly db: SqliteDb, readonly instanceID: string,
    private readonly publish?: (directory: string, event: Omit<AgentHookEvent, 'signal'> & { outcome: AgentHookName }) => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_packages (
      instance TEXT NOT NULL, id TEXT NOT NULL, manifest TEXT NOT NULL, PRIMARY KEY(instance,id));
      CREATE TABLE IF NOT EXISTS agent_grants (
      instance TEXT NOT NULL, directory TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL, nonce TEXT NOT NULL, engines TEXT NOT NULL,
      PRIMARY KEY(instance,directory,id));
      CREATE TABLE IF NOT EXISTS agent_writes (identity TEXT PRIMARY KEY, created INTEGER NOT NULL);`);
    for (const row of db.prepare('SELECT id,manifest FROM agent_packages WHERE instance=?').all<{id:string;manifest:string}>(instanceID)) {
      try {
        const raw: unknown = JSON.parse(row.manifest);
        const plugin = parseAgentPackage(raw);
        if (row.id === plugin.id) this.entries.set(row.id, { plugin, source: 'installed', revision: digest(raw) });
      } catch { console.warn('[agent-plugins] skipped invalid private package'); }
    }
    for (const row of db.prepare('SELECT directory,id,revision,nonce,engines FROM agent_grants WHERE instance=?').all<Omit<Grant,'engines'> & {directory:string; engines:string}>(instanceID)) {
      this.directoryGrants(row.directory).set(row.id, { ...row, engines: row.engines.split(',') });
    }
  }

  private directoryGrants(root: string) {
    const grants = this.grants.get(root) ?? new Map<string, Grant>();
    this.grants.set(root, grants);
    return grants;
  }

  /** Restored queue entries may start before the Host's trusted definitions are registered. */
  beginStartup(projects: () => Promise<readonly string[]>) {
    this.projects = projects;
    this.startup = new Promise(resolve => { this.releaseStartup = resolve; });
  }

  ready() {
    this.releaseStartup?.();
    this.releaseStartup = undefined;
    this.startup = undefined;
  }

  private async checkProject(directory: string) {
    if (!this.projects) return;
    const roots = await this.projects();
    if (!roots.some(root => {
      try { return canonicalPluginDirectory(root) === directory; } catch { return false; }
    })) fail('PLUGIN_PROJECT_UNAVAILABLE');
  }

  register(plugin: AgentPlugin, source: 'native' | 'builtin') {
    assertAgentPlugin(plugin);
    if (this.entries.has(plugin.id) || plugin.tools?.some(tool => tool.name === skillTool)) fail('PLUGIN_DUPLICATE');
    const revision = digest([source, plugin, Object.keys(plugin.hooks ?? {}), plugin.instructions?.map(item => typeof item.content)]);
    this.entries.set(plugin.id, { plugin, revision, source });
  }

  install(raw: unknown, expected?: string) {
    const plugin = parseAgentPackage(raw);
    const old = this.entries.get(plugin.id);
    if (old?.revision !== expected || (old && old.source !== 'installed') || /^yuri(?:$|[._-])/i.test(plugin.id) ||
        plugin.tools?.some(t => /^yuri_/i.test(t.name)) || plugin.skills?.some(s => ['yuri', 'change-yuri'].includes(s.id))) fail('PLUGIN_CONFLICT');
    const revision = digest(raw);
    if (old?.revision === revision) return revision;
    this.db.transaction(() => {
      this.db.prepare('INSERT OR REPLACE INTO agent_packages VALUES (?,?,?)').run(this.instanceID, plugin.id, JSON.stringify(raw));
      this.db.prepare('DELETE FROM agent_grants WHERE instance=? AND id=?').run(this.instanceID, plugin.id);
    });
    this.revoke(plugin.id);
    this.entries.set(plugin.id, { plugin, source: 'installed', revision });
    return revision;
  }

  uninstall(id: string, revision: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.revision !== revision || entry.source !== 'installed') fail('PLUGIN_CONFLICT');
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM agent_packages WHERE instance=? AND id=?').run(this.instanceID, id);
      this.db.prepare('DELETE FROM agent_grants WHERE instance=? AND id=?').run(this.instanceID, id);
    });
    this.entries.delete(id);
    this.revoke(id);
  }

  private revoke(id: string, root?: string) {
    for (const [key, grants] of this.grants) {
      if (root && root !== key) continue;
      grants.delete(id);
      if (!grants.size) this.grants.delete(key);
    }
    for (const lease of this.leases) if ((!root || root === lease.directory) && lease.ids.has(id)) lease.controller.abort();
  }

  list(directory: string) {
    const grants = this.grants.get(canonicalPluginDirectory(directory));
    return [...this.entries.values()].map(({ plugin, source, revision }) => ({
      id: plugin.id, name: plugin.name, version: plugin.version, source, revision,
      enabled: grants?.get(plugin.id)?.revision === revision,
      skills: plugin.skills?.map(item => item.id) ?? [], tools: plugin.tools?.map(item => item.name) ?? [],
      methods: plugin.methods?.map(item => item.id) ?? [], hooks: [...Object.keys(plugin.hooks ?? {}),
        ...(plugin.instructions?.some(item => typeof item.content === 'function') ? ['instructions.compose'] : [])],
      permissions: [...new Set([...(plugin.methods ?? []).map(item => item.access), ...(plugin.instructions ?? []).map(item => item.channel)])],
      engines: plugin.engines.filter(engine => {
        const grant = grants?.get(plugin.id);
        if (grant?.revision === revision && !grant.engines.includes(engine)) return false;
        try { validateChannels(plugin, engine); return true; } catch { return false; }
      }),
    }));
  }

  enable(directory: string, id: string, revision: string, enabled: boolean, available?: readonly string[]) {
    const root = canonicalPluginDirectory(directory);
    const entry = this.entries.get(id);
    if (!entry || entry.revision !== revision || this.closed) throw new Error('PLUGIN_CONFLICT');
    if (enabled) {
      if (this.grants.get(root)?.get(id)?.revision === revision) return;
      const engines = entry.plugin.engines.filter(engine => supported.has(engine) && (!available || available.includes(engine)));
      if (!engines.length) fail('PLUGIN_ENGINE_UNSUPPORTED');
      for (const engine of engines) {
        validateChannels(entry.plugin, engine);
        for (const other of this.active(root, engine)) {
          if (other.id === id) continue;
          if (other.tools?.some(tool => entry.plugin.tools?.some(t => t.name === tool.name)) ||
            other.skills?.some(skill => entry.plugin.skills?.some(s => s.id === skill.id))) fail('PLUGIN_NAME_CONFLICT');
        }
      }
      const nonce = randomUUID();
      this.db.prepare('INSERT OR REPLACE INTO agent_grants VALUES (?,?,?,?,?,?)').run(this.instanceID, root, id, revision, nonce, engines.join(','));
      this.directoryGrants(root).set(id, { id, revision, nonce, engines });
    } else {
      this.db.prepare('DELETE FROM agent_grants WHERE instance=? AND directory=? AND id=?').run(this.instanceID, root, id);
      this.revoke(id, root);
    }
  }

  private active(root: string, engine: string) {
    const plugins: AgentPlugin[] = [];
    for (const grant of this.grants.get(root)?.values() ?? []) {
      const entry = this.entries.get(grant.id);
      if (entry?.revision === grant.revision && grant.engines.includes(engine) && entry.plugin.engines.includes(engine)) plugins.push(entry.plugin);
    }
    return plugins.sort((a, b) => a.id.localeCompare(b.id));
  }

  revision(directory: string, engine: string, skills: readonly string[] = []) {
    if (this.closed) fail('PLUGIN_HOST_CLOSED');
    if (!this.grants.size && !skills.length) return '';
    const root = canonicalPluginDirectory(directory);
    const plugins = this.active(root, engine);
    for (const plugin of plugins) validateChannels(plugin, engine);
    for (const id of skills) if (!plugins.some(plugin => plugin.skills?.some(skill => skill.id === id))) fail('PLUGIN_SKILL_UNAVAILABLE');
    return plugins.length ? digest(plugins.map(plugin => {
      const grant = this.grants.get(root)!.get(plugin.id)!;
      return [plugin.id, grant.revision, grant.nonce];
    })) : '';
  }

  async run(scope: AgentPluginScope, revision: string, execute: (extensions: AgentExtensions) => Promise<void>) {
    if (scope.instanceID !== this.instanceID || !revision) fail('PLUGIN_SCOPE_INVALID');
    if (this.startup) {
      scope.signal.throwIfAborted();
      let interrupt!: () => void;
      const stopped = new Promise<void>(resolve => { interrupt = resolve; });
      scope.signal.addEventListener('abort', interrupt, { once: true });
      try { await Promise.race([this.startup, stopped]); }
      finally { scope.signal.removeEventListener('abort', interrupt); }
    }
    scope.signal.throwIfAborted();
    const directory = canonicalPluginDirectory(scope.directory);
    await this.checkProject(directory);
    const plugins = this.active(directory, scope.engine);
    const lease = { directory, ids: new Set(plugins.map(p => p.id)), controller: new AbortController() };
    const signal = AbortSignal.any([scope.signal, lease.controller.signal]);
    const check = () => {
      signal.throwIfAborted();
      if (this.revision(scope.directory, scope.engine, scope.skills) !== revision) fail('PLUGIN_GRANT_CHANGED');
    };
    check();
    this.leases.add(lease);
    const started = Date.now();
    const run = { runID: randomUUID(), engine: scope.engine, sessionID: scope.sessionID, messageID: scope.messageID };
    const hooks = async (kind: AgentHookName, tool?: string, callID?: string, inputDigest?: string) => {
      let ask = false;
      for (const plugin of plugins) {
        const handler = plugin.hooks?.[kind];
        if (!handler) continue;
        check();
        const result = await runHook(handler, { ...run, tool, callID, inputDigest, signal, skillIDs: scope.skills?.slice() });
        if (result === 'deny') fail('PLUGIN_DENIED');
        if (result === 'ask') ask = true;
      }
      return ask;
    };
    const messages = { system: [] as string[], developer: [] as string[], context: [] as string[] };
    const bindings = new Map<string, { plugin: AgentPlugin; method: PluginMethod; description: string }>();
    const calls = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();
    const invoke = async (id: string, name: string, input: unknown, callSignal: AbortSignal) => {
      const binding = bindings.get(name);
      if (!binding || !isRecord(input)) throw new Error('PLUGIN_TOOL_UNAVAILABLE');
      const { method, plugin } = binding;
      assertPluginValue(method.inputSchema, input);
      const inputDigest = digest(input);
      const ask = await hooks('tool.before', name, id, inputDigest);
      check();
      callSignal.throwIfAborted();
      if (ask || method.access !== 'read') {
        const details = `${plugin.name} · ${name}\n${JSON.stringify(input)}`;
        if (details.length > 8192 || !await scope.approve(id, details, callSignal)) fail('PLUGIN_DENIED');
      }
      await this.checkProject(directory);
      check();
      callSignal.throwIfAborted();
      if (method.access !== 'read') {
        const identity = digest([scope.instanceID, directory, scope.sessionID, scope.messageID, id]);
        const written = this.db.prepare('INSERT OR IGNORE INTO agent_writes VALUES (?,?)').run(identity, Date.now());
        if (!written.changes) fail('PLUGIN_WRITE_ALREADY_ATTEMPTED');
      }
      const result = await method.execute(input, { ...scope, directory, signal: callSignal,
        delegate: plugin.id === 'yuri-delegate' ? scope.delegate : undefined });
      callSignal.throwIfAborted();
      check();
      if (method.outputSchema) assertPluginValue(method.outputSchema, result);
      if (await hooks('tool.after', name, id, inputDigest)) fail('PLUGIN_RESULT_DENIED');
      check();
      return result;
    };
    let outcome: AgentHookName = 'turn.failed';
    try {
      for (const plugin of plugins) {
        for (const tool of plugin.tools ?? []) {
          const method = plugin.methods?.find(m => m.id === tool.method);
          if (!method || bindings.has(tool.name)) throw new Error('PLUGIN_BINDING_INVALID');
          bindings.set(tool.name, { plugin, method, description: tool.description });
        }
        for (const skill of plugin.skills ?? []) {
          messages.context.push(`Skill ${skill.id}: ${scope.skills?.includes(skill.id) ? skill.content : skill.summary}`);
        }
        for (const item of plugin.instructions ?? []) {
          if (!supportsChannel(scope.engine, item.channel)) continue;
          const content = typeof item.content === 'string' ? item.content :
            await runHook(item.content, { ...run, skillIDs: scope.skills?.slice(), signal });
          if (typeof content !== 'string' || content.length > 16384 || content.includes('\0') || (item.required && !content.trim())) {
            fail('PLUGIN_INSTRUCTION_INVALID');
          }
          if (content) messages[item.channel].push(content);
        }
      }
      const skills = new Map(plugins.flatMap(plugin => (plugin.skills ?? []).map(skill => [skill.id, { plugin, skill }] as const)));
      if (skills.size) {
        messages.context.unshift(`Use ${skillTool} with the skill id to read the full instructions when applicable.`);
        bindings.set(skillTool, {
          plugin: plugins[0]!, description: 'Read an enabled Yuri skill by id for this turn.',
          method: {
            id: skillTool, access: 'read', inputSchema: { type: 'object', required: ['id'], additionalProperties: false,
              properties: { id: { type: 'string', enum: [...skills.keys()] } } },
            execute: async input => skills.get(String(input.id))!.skill.content,
          },
        });
      }
      if (bindings.size > 256 || Object.values(messages).some(parts => parts.join('\n').length > 131072)) fail('PLUGIN_PLAN_TOO_LARGE');
      if (await hooks('turn.before') && !await scope.approve(scope.messageID, plugins.map(plugin => plugin.name).join(', '), signal)) fail('PLUGIN_DENIED');
      check();
      await execute({
        signal, system: messages.system.join('\n'), developer: messages.developer.join('\n'), context: messages.context.join('\n'),
        tools: [...bindings].map(([name, { method, description }]) => ({ name, description, inputSchema: method.inputSchema })),
        call: async (id, name, input, cancellation) => {
          check();
          cancellation?.throwIfAborted();
          if (!id || id.length > 256 || !bindings.has(name)) fail('PLUGIN_TOOL_UNAVAILABLE');
          const fingerprint = digest([name, input]);
          const prior = calls.get(id);
          if (prior) return prior.fingerprint === fingerprint ? prior.promise : fail('PLUGIN_CALL_CONFLICT');
          if (calls.size >= 256) fail('PLUGIN_CALL_LIMIT');
          const promise = invoke(id, name, structuredClone(input), cancellation ? AbortSignal.any([signal, cancellation]) : signal);
          calls.set(id, { fingerprint, promise });
          return promise;
        },
      });
      check();
      outcome = 'turn.completed';
    } finally {
      this.leases.delete(lease);
      if (signal.aborted) outcome = 'turn.cancelled';
      lease.controller.abort();
      const event = { ...run, outcome, elapsedMs: Date.now() - started };
      try { this.publish?.(directory, event); } catch { /* Observer delivery cannot change an execution result. */ }
      for (const plugin of plugins) {
        if (this.closed || !this.grants.get(directory)?.has(plugin.id)) continue;
        const observe = plugin.hooks?.[outcome];
        if (observe) void runHook(observe, { ...event, signal: new AbortController().signal }).catch(() => {});
      }
    }
  }

  close() {
    this.closed = true;
    this.ready();
    for (const lease of this.leases) lease.controller.abort();
    this.leases.clear();
  }
}

async function runHook<T>(handler: (event: AgentHookEvent) => Promise<T>, event: AgentHookEvent) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  const signal = AbortSignal.any([controller.signal, event.signal]);
  let rejectAbort!: () => void;
  const abort = new Promise<never>((_, reject) => { rejectAbort = () => reject(new Error('PLUGIN_HOOK_INTERRUPTED')); });
  signal.addEventListener('abort', rejectAbort, { once: true });
  try { signal.throwIfAborted(); return await Promise.race([handler({ ...event, signal }), abort]); }
  finally { clearTimeout(timer); signal.removeEventListener('abort', rejectAbort); }
}
