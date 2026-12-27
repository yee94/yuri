import { constants } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { isRecord } from '../../core/values.ts';
import { spawnAgentProcess } from './acp.ts';

const probes = {
  'claude-code': {
    command: 'claude', args: ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--no-session-persistence', '--setting-sources', 'user', '--strict-mcp-config', '--disable-slash-commands',
      '--settings', '{"disableAllHooks":true}'],
  },
  codex: { command: 'codex', args: ['app-server'] },
  antigravity: { command: 'agy', args: ['models'] },
};

type Engine = keyof typeof probes;
type Model = { id: string; name: string };

// Catalog paths are untrusted. Check every component before opening, then verify
// the opened file's identity and location before reading even one byte.
async function projectText(root: string, file: string, limit = 1024 * 1024): Promise<string | undefined> {
  const path = relative(root, file);
  const parts = path.split(sep);
  if (isAbsolute(path) || parts.some(part => !part || part === '..' || part.includes(':'))) return;
  try {
    if (!(await lstat(root)).isDirectory()) return;
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) return;
    }
    const before = await lstat(file);
    if (!before.isFile() || before.nlink !== 1 || before.size > limit || await realpath(file) !== file) return;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > limit || info.dev !== before.dev || info.ino !== before.ino ||
          await realpath(file) !== file) return;
      const buffer = Buffer.alloc(info.size);
      for (let offset = 0; offset < info.size;) {
        const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      return buffer.toString('utf8').replace(/^\uFEFF/, '');
    } finally {
      await handle.close();
    }
  } catch { return undefined; }
}

async function projectJson(root: string, file: string, limit?: number): Promise<Record<string, unknown>> {
  const text = await projectText(root, file, limit);
  if (text) {
    try {
      const value: unknown = JSON.parse(text);
      if (isRecord(value)) return value;
    } catch { /* A broken optional project file must not hide the account catalog. */ }
  }
  return {};
}

function mergeModel(models: Map<string, Model>, value: unknown, label?: unknown) {
  if (typeof value !== 'string') return;
  const id = value.trim();
  if (!id || id === '__default__' || id === 'default' || id === 'inherit' || /\s|\$\{|:\/\//.test(id)) return;
  const name = typeof label === 'string' && label.trim() ? label.trim() : models.get(id)?.name ?? id;
  models.set(id, { id, name });
}

async function mergeClaude(root: string, models: Map<string, Model>) {
  const layers = await Promise.all(['settings.json', 'settings.local.json'].map(name => projectJson(root, join(root, '.claude', name))));
  const env = new Map<string, string>();
  for (const layer of layers) {
    if (!isRecord(layer.env)) continue;
    for (const [key, value] of Object.entries(layer.env)) {
      if (/^ANTHROPIC_(?:MODEL|DEFAULT_MODEL|CUSTOM_MODEL_OPTION|SMALL_FAST_MODEL|DEFAULT_(?:FABLE|OPUS|SONNET|HAIKU)_MODEL)(?:_NAME)?$/.test(key) &&
          typeof value === 'string') env.set(key, value);
    }
  }
  const settings = { ...layers[0], ...layers[1] };
  mergeModel(models, settings.model);
  for (const [key, value] of env) {
    if (key.endsWith('_NAME')) continue;
    const label = env.get(`${key}_NAME`);
    mergeModel(models, value, label);
    const alias = /^ANTHROPIC_DEFAULT_(FABLE|OPUS|SONNET|HAIKU)_MODEL$/.exec(key)?.[1];
    if (alias && models.has(value)) {
      for (const suffix of ['', '[1m]']) {
        const id = alias.toLowerCase() + suffix;
        if (models.has(id)) mergeModel(models, id, `${id} · ${label || value}`);
      }
    }
  }
  if (Array.isArray(settings.availableModels)) {
    for (const id of settings.availableModels) mergeModel(models, id);
  }
  if (isRecord(settings.modelPicker) && Array.isArray(settings.modelPicker.options)) {
    for (const option of settings.modelPicker.options) {
      if (isRecord(option)) mergeModel(models, option.model, option.label);
    }
  }
}

// Skip multiline strings even in arrays: their contents can look like settings.
function* scalarLines(text: string) {
  let block = '';
  for (const line of text.split(/\r?\n/)) {
    let skip = !!block;
    for (let i = 0; i < line.length; i++) {
      if (block) {
        if (block === '"""' && line[i] === '\\') i++;
        else if (line.startsWith(block, i)) { block = ''; i += 2; }
        continue;
      }
      if (line[i] === '#') break;
      const quote = line[i];
      if (quote !== '"' && quote !== "'") continue;
      if (line.startsWith(quote.repeat(3), i)) {
        block = quote.repeat(3);
        skip = true;
        i += 2;
      } else {
        while (++i < line.length && line[i] !== quote) if (quote === '"' && line[i] === '\\') i++;
      }
    }
    if (!skip) yield line.trim();
  }
}

// Read only the three scalar TOML settings used by the picker. Never interpret
// instructions, provider tables, environment references or shell expressions.
function codexSettings(text: string) {
  const top = new Map<string, string>();
  const profiles = new Map<string, Map<string, string>>();
  let table: Map<string, string> | undefined = top;
  for (const line of scalarLines(text)) {
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const profile = /^\[\s*profiles\s*\.\s*(?:([\w-]+)|"([^"]+)"|'([^']+)')\s*\]\s*(?:#.*)?$/.exec(line);
      table = undefined;
      if (profile) {
        const name = profile[1] ?? profile[2] ?? profile[3];
        table = new Map();
        profiles.set(name, table);
      }
      continue;
    }
    if (!table) continue;
    const pair = /^(profile|model|model_catalog_json)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (!pair) continue;
    const value = pair[2];
    try { table.set(pair[1], value.startsWith('"') ? JSON.parse(value) : value.slice(1, -1)); }
    catch { /* Unsupported TOML escape. */ }
  }
  const active = profiles.get(top.get('profile') ?? '');
  return (key: string) => active?.get(key) ?? top.get(key);
}

async function mergeCodex(root: string, project: string, models: Map<string, Model>) {
  const dir = join(root, '.codex');
  const text = await projectText(root, join(dir, 'config.toml'));
  if (!text) return;
  const setting = codexSettings(text);
  mergeModel(models, setting('model'));
  const catalog = setting('model_catalog_json')?.trim();
  if (!catalog || !catalog.endsWith('.json') || catalog.startsWith('~') || catalog.includes('${')) return;
  // The selected root may have a system path alias (e.g. macOS temporary directories).
  const file = isAbsolute(catalog) && catalog.startsWith(project + sep)
    ? resolve(root, relative(project, catalog)) : resolve(dir, catalog);
  const data = await projectJson(root, file, 8 * 1024 * 1024);
  if (!Array.isArray(data.models)) return;
  for (const entry of data.models) {
    if (isRecord(entry) && (entry.visibility === undefined || entry.visibility === 'list')) {
      mergeModel(models, entry.slug, entry.display_name);
    }
  }
}

async function discover(engine: Engine, cwd: string): Promise<Model[]> {
  const { child, close } = spawnAgentProcess({ ...probes[engine], env: { PWD: cwd } }, cwd);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const models = new Map<string, Model>();
  function add(id: unknown, name: unknown) {
    if (typeof id !== 'string' || !id.trim() || id === '__default__' || models.has(id)) return;
    models.set(id, { id, name: typeof name === 'string' && name.trim() ? name : id });
  }
  const failed = new Error('CLI model discovery failed');
  let failure = false;
  function stop() {
    failure = true;
    lines.close();
    void close(true);
  }
  child.once('error', stop);
  child.stdin.on('error', stop);
  lines.on('error', stop);
  const timeout = setTimeout(stop, 15_000);
  const send = (frame: object) => child.stdin.write(`${JSON.stringify(frame)}\n`);
  try {
    let id = 1;
    const cursors = new Set<string>();
    if (engine === 'claude-code') {
      send({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } });
    } else if (engine === 'codex') {
      send({ id, method: 'initialize', params: { clientInfo: { name: 'yuri', version: '1' } } });
    } else child.stdin.end();

    let complete = false;
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (engine === 'antigravity') {
        const fields = line.split('\t');
        if (fields.length === 2 && /^[-\w./:]+$/.test(fields[0])) add(fields[0], fields[1]);
        continue;
      }
      const frame: unknown = JSON.parse(line);
      if (!isRecord(frame)) throw failed;
      if (engine === 'claude-code') {
        if (frame.type === 'result') throw failed;
        if (frame.type !== 'control_response' || !isRecord(frame.response) || frame.response.request_id !== 'models') continue;
        const { subtype, response } = frame.response;
        if (subtype !== 'success' || !isRecord(response) || !Array.isArray(response.models)) throw failed;
        for (const model of response.models) {
          if (isRecord(model) && model.value !== 'default') add(model.value, model.displayName);
        }
      } else {
        if (frame.id !== id || frame.method !== undefined) continue;
        if (frame.error || !isRecord(frame.result)) throw failed;
        if (id === 1) {
          send({ method: 'initialized' });
          send({ id: ++id, method: 'model/list', params: {} });
          continue;
        }
        const { data, nextCursor } = frame.result;
        if (!Array.isArray(data)) throw failed;
        for (const model of data) {
          if (isRecord(model) && !model.hidden) add(model.model ?? model.id, model.displayName);
        }
        if (nextCursor != null && nextCursor !== '') {
          if (typeof nextCursor !== 'string' || cursors.has(nextCursor)) throw failed;
          cursors.add(nextCursor);
          send({ id: ++id, method: 'model/list', params: { cursor: nextCursor } });
          continue;
        }
      }
      complete = true;
      break;
    }
    if (engine === 'antigravity') {
      await close();
      complete = child.exitCode === 0;
    }
    if (!complete || failure || !models.size) throw failed;
    return [...models.values()];
  } catch {
    // Protocol errors and the initialization envelope can contain account information.
    throw failed;
  } finally {
    clearTimeout(timeout);
    lines.close();
    await close(true);
  }
}

export async function listEngineModels(engine: Engine, directory: string): Promise<Model[]> {
  const project = resolve(directory);
  if (!(await lstat(project)).isDirectory()) throw new Error('Invalid model discovery directory');
  const root = await realpath(project);
  // Catalogs belong to the signed-in CLI. Never start project hooks or create project sessions for a picker.
  const cwd = await mkdtemp(join(tmpdir(), 'yuri-models-'));
  try {
    const native = await discover(engine, cwd);
    if (engine === 'antigravity') return native;
    const models = new Map(native.map(model => [model.id, model]));
    if (engine === 'claude-code') await mergeClaude(root, models);
    else await mergeCodex(root, project, models);
    return [...models.values()];
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
