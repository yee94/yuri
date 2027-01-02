import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isRecord } from '../../core/values.ts';
import { mimeFor } from '../../domains/workspace/fs-service.ts';
import type { SqliteDb } from '../../core/sqlite.ts';
import { readConfigFile, yuriConfigFilePath } from '../../plugins/config-files.ts';
import { extractConfigPluginEntries } from '../../plugins/plugin-config.ts';
import type { BuiltinMessage, BuiltinSessionInfo } from './builtin-engine.ts';
import type { BuiltinServerHandler } from './opencode-builtin.ts';
import type { YuriSharedConfigDocument } from '../../domains/swarm/config/types.ts';

/** Only the child receives this projection. Native clients keep their own config and database. */
export function projectPrivateOpenCodeConfig(dataDir: string, configDir: string, sharedPlugins?: YuriSharedConfigDocument['plugins'], remoteProviders: Record<string, unknown> = {}) {
  const root = path.join(dataDir, 'private-opencode');
  const dir = path.join(root, 'config', 'opencode');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const doc = readConfigFile(yuriConfigFilePath(configDir));
  const source = { ...(isRecord(doc.preferences) ? doc.preferences : {}), ...doc };
  const config: Record<string, unknown> = {};
  for (const key of ['permission', 'mcp', 'lsp', 'experimental', 'agents', 'commands', 'model', 'small_model', 'instructions', 'formatter', 'default_agent']) {
    if (Object.hasOwn(source, key)) config[key] = source[key];
  }
  if (source.plugins ?? source.plugin) {
    // Match the exact locally installed package. Never forward a local credential
    // into a different shared endpoint or install code just because a peer added it.
    const shared = new Map(extractConfigPluginEntries({ plugins: sharedPlugins }).entries.map(entry => [entry.spec, entry]));
    config.plugins = extractConfigPluginEntries(source).entries.map(local => {
      const { spec, enabled, options } = shared.get(local.spec) ?? local;
      if (!local.enabled || !enabled) return `-${spec}`;
      return options ? { package: spec, options } : spec;
    });
  }
  const providers = isRecord(source.providerOverrides) ? { ...source.providerOverrides } : {};
  for (const [id, models] of Object.entries(isRecord(source.providerModels) ? source.providerModels : {})) {
    providers[id] = { ...(isRecord(providers[id]) ? providers[id] : {}), models };
  }
  for (const [id, value] of Object.entries(isRecord(source.providers) ? source.providers : {})) {
    if (!isRecord(value) || value.enabled === false || isRecord(value.apiKey)) continue;
    const options = isRecord(value.options) ? value.options : {};
    providers[id] = value.baseURL ? {
      ...options,
      ...(value.models ? { models: value.models } : {}),
      ...(value.headers ? { headers: value.headers } : {}),
      settings: { ...(isRecord(options.settings) ? options.settings : {}), baseURL: value.baseURL },
    } : value;
  }
  if (Object.keys(providers).length || Object.keys(remoteProviders).length) config.providers = { ...remoteProviders, ...providers };
  const target = path.join(dir, 'opencode.jsonc');
  const contents = JSON.stringify(config);
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === contents) return;
  const tmp = `${target}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, contents, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, target);
}

export function privateOpenCodeEnv(dataDir: string, configDir: string, sharedPlugins?: YuriSharedConfigDocument['plugins']): NodeJS.ProcessEnv {
  projectPrivateOpenCodeConfig(dataDir, configDir, sharedPlugins);
  const root = path.join(dataDir, 'private-opencode');
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('YURI_') || name.startsWith('OPENCODE_')) delete env[name];
  }
  return { ...env, XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'), XDG_STATE_HOME: path.join(root, 'state') };
}

function historyFile(file: unknown, dataDir: string) {
  if (!isRecord(file) || typeof file.uri !== 'string') return file;
  const uri = file.uri;
  const inline = /^data:([^;,]+);base64,/.exec(uri);
  if (inline) return { name: file.name, data: uri.slice(inline[0].length), mime: inline[1], source: { type: 'inline' } };
  let data = '';
  let mime = 'application/octet-stream';
  if (uri.startsWith('file:')) {
    try {
      const target = fs.realpathSync(fileURLToPath(uri));
      mime = mimeFor(target);
      const hash = /^([a-f0-9]{64})\.[a-z0-9]+$/.exec(path.basename(target))?.[1];
      const roots = [path.join(os.tmpdir(), 'yuri-prompt-attachments'), path.join(dataDir, 'prompt-attachments')];
      if (hash && roots.some(root => fs.existsSync(root) && fs.realpathSync(root) === path.dirname(target))) {
        const bytes = fs.readFileSync(target);
        if (createHash('sha256').update(bytes).digest('hex') === hash) data = bytes.toString('base64');
      }
    } catch { /* Keep the URI if the temporary attachment expired. */ }
  }
  return { name: file.name, data, mime, source: { type: 'uri', uri } };
}

/** Preserve IDs referenced by existing project tabs. Never replay prompts or resurrect deleted sessions. */
export async function importBuiltinSessions(db: SqliteDb, server: BuiltinServerHandler) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='builtin_sessions'").get()) return;
  db.exec('CREATE TABLE IF NOT EXISTS private_session_import (id TEXT PRIMARY KEY)');
  const pending = db.prepare('SELECT data FROM builtin_sessions WHERE id NOT IN (SELECT id FROM private_session_import) ORDER BY rowid').all<{ data: string }>();
  for (const row of pending) {
    try {
      const info: BuiltinSessionInfo = JSON.parse(row.data);
      const messages = db.prepare('SELECT data FROM builtin_messages WHERE session_id = ? ORDER BY position').all<{ data: string }>(info.id).map(({ data }) => {
        const message: BuiltinMessage = JSON.parse(data);
        if (message.type === 'user') return { ...message, text: message.text ?? '', files: message.files?.map(file => historyFile(file, path.dirname(db.path))) };
        return { ...message, agent: message.agent ?? info.agent ?? 'build', model: message.model ?? info.model ?? { id: 'historical', providerID: 'imported' }, content: message.content ?? [] };
      });
      const response = await server.fetch(new Request('http://runtime.invalid/api/experimental/session/import', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: info.location, info: { ...info, title: info.title ?? messages.find(m => m.type === 'user')?.text?.slice(0, 80) ?? info.id }, messages }),
      }));
      if (!response.ok || (await response.json() as { data?: { id?: string } }).data?.id !== info.id) throw new Error('Import failed');
      db.prepare('INSERT OR IGNORE INTO private_session_import (id) VALUES (?)').run(info.id);
    } catch {
      console.warn('[gateway] Private runtime session import incomplete. Will retry on restart.');
    }
  }
}
