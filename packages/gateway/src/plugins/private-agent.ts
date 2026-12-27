import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { isRecord } from '../core/values.ts';

type Stop = () => Promise<void>;
type Scope = { home: string; signal: AbortSignal; children: Set<Stop>; finished: boolean };
const scopes = new AsyncLocalStorage<Scope>();

/**
 * Host-only YURI_PRIVATE_CREDENTIALS_FILE points at an absolute, dedicated JSON file
 * in a trusted directory, owned by the Host uid, mode 0600, no links, at most 64 KiB.
 * Schema: { version: 1, engines: { [engine]: { apiKey, baseURL } } }.
 * Pi requires a bare model ID. OpenCode accepts provider/model or a bare ID
 * under yuri. Both use a dedicated OpenAI Chat Completions endpoint.
 * Use an HTTPS API root or loopback HTTP, without userinfo, query, fragment or secrets.
 * Never put keys in Host environment variables. Ordinary processes can inherit the path.
 * Only use trusted executables, workspaces and tools: the selected CLI and its children
 * can read its key, and same-user code can open the original file. This is no sandbox.
 * Windows file ACLs cannot be proven by POSIX mode checks, so file auth fails closed.
 */
const credentials = new Map<string, readonly [string, string]>([
  ['codex', ['OPENAI_API_KEY', 'OPENAI_BASE_URL']],
  ['claude-code', ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']],
  ['gemini', ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']],
]);

async function readOwnedFile(path: string, limit: number): Promise<unknown> {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(path) || !constants.O_NOFOLLOW) throw new Error('Unsupported private file');
  const before = await lstat(path);
  if (!before.isFile() || before.uid !== uid || before.nlink !== 1 || (before.mode & 0o7777) !== 0o600) {
    throw new Error('Invalid private file');
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.uid !== uid ||
      (info.mode & 0o7777) !== 0o600 || info.nlink !== 1 || info.size > limit) throw new Error('Unsafe private file');
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw new Error('Private file changed');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

function endpoint(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/]+/i.test(value) || /[\s\\?#@]/.test(value)) return;
  const url = new URL(value);
  if (url.username || url.password) return;
  if (url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname)) return url.href.replace(/\/$/, '');
}

async function readCredentials(engine: string, path: string | undefined) {
  if (path === undefined || (engine !== 'pi' && engine !== 'opencode' && !credentials.has(engine))) return;
  try {
    const json = await readOwnedFile(path, 65536);
    if (!isRecord(json) || json.version !== 1 || !isRecord(json.engines)) throw new Error();
    if (!Object.hasOwn(json.engines, engine)) return;
    const entry = json.engines[engine];
    if (!isRecord(entry) || typeof entry.apiKey !== 'string' || !/^[!-~]{1,8192}$/.test(entry.apiKey)) throw new Error();
    const base = endpoint(entry.baseURL);
    if (!base) throw new Error();
    if (engine === 'pi' || engine === 'opencode') {
      const format = engine === 'pi' ? /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
        : /^(?:[a-z][a-z0-9_-]{0,63}\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
      if (Object.keys(entry).some(key => !['apiKey', 'baseURL', 'model'].includes(key)) ||
        typeof entry.model !== 'string' || !format.test(entry.model)) throw new Error();
      return { apiKey: entry.apiKey, base, model: entry.model };
    }
    return { apiKey: entry.apiKey, base };
  } catch {
    // URL and JSON parse failures may include the rejected secret in their message.
    throw new Error('Invalid Yuri private agent credentials');
  }
}

/** Checks provisioned values only. No profile, CLI, network request or credential cache. */
export async function privateCredentialsAvailable(engine: string): Promise<boolean> {
  try {
    return Boolean(await readCredentials(engine, process.env.YURI_PRIVATE_CREDENTIALS_FILE));
  } catch {
    return false;
  }
}

async function authorize(engine: string, env: Record<string, string>, path: string | undefined) {
  const entry = await readCredentials(engine, path);
  if (!entry) return;
  const { base } = entry;
  try {
    if (engine === 'opencode' && entry.model) {
      env.YURI_OPENCODE_API_KEY = entry.apiKey;
      env.YURI_OPENCODE_BASE_URL = base;
      env.YURI_OPENCODE_MODEL = entry.model.includes('/') ? entry.model : `yuri/${entry.model}`;
      return;
    }
    if (entry.model) {
      const dir = join(env.HOME!, '.pi', 'agent');
      await mkdir(dir, { mode: 0o700, recursive: true });
      env.PI_CODING_AGENT_DIR = dir;
      env.YURI_PI_API_KEY = entry.apiKey;
      env.YURI_PI_MODEL = `yuri/${entry.model}`;
      const provider = { api: 'openai-completions', baseUrl: base, apiKey: '$YURI_PI_API_KEY',
        models: [{ id: entry.model, name: entry.model }] };
      await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { yuri: provider } }), { flag: 'wx', mode: 0o600 });
      return;
    }
    const names = credentials.get(engine);
    if (!names) throw new Error();
    const [keyName, urlName] = names;
    env[keyName] = entry.apiKey;
    env[urlName] = base;
    if (engine === 'codex') {
      const config = `model_provider = "yuri"\n[model_providers.yuri]\nname = "Yuri"\nwire_api = "responses"\nbase_url = ${JSON.stringify(base)}\nenv_key = "OPENAI_API_KEY"\n`;
      await writeFile(join(env.CODEX_HOME!, 'config.toml'), config, { flag: 'wx', mode: 0o600 });
    }
  } catch {
    throw new Error('Invalid Yuri private agent credentials');
  }
}

const ownerFile = '.yuri-private-owner.json';
const expiry = 24 * 60 * 60 * 1000;
let nextSweep = 0;

/** Only reclaim marked profiles of our uid after confirmed Host death. PID reuse retains a directory. */
export async function sweepPrivateAgents(root: string) {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  for (const name of await readdir(root)) {
    if (!/^yuri-agent-[A-Za-z0-9]{6}$/.test(name)) continue;
    const dir = join(root, name);
    try {
      const info = await lstat(dir);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700) continue;
      const owner = await readOwnedFile(join(dir, ownerFile), 1024);
      if (!isRecord(owner) || owner.version !== 1 || owner.home !== dir || owner.uid !== uid ||
        owner.dev !== info.dev || owner.ino !== info.ino ||
        typeof owner.created !== 'number' || !Number.isSafeInteger(owner.created) || owner.created <= 0 ||
        owner.created > Date.now() - expiry || typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) ||
        owner.pid <= 0 || owner.pid > 0x7fffffff) continue;
      try { process.kill(owner.pid, 0); continue; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }
      const current = await lstat(dir);
      if (current.dev === info.dev && current.ino === info.ino && current.ctimeMs === info.ctimeMs) {
        await rm(dir, { recursive: true, force: true });
      }
    } catch { /* Missing, unverifiable or busy profiles are retained. */ }
  }
}

// Check before spawn. A late continuation must not recreate a deleted profile.
export function privateAgentProcesses(env: Readonly<Record<string, string>> | undefined) {
  const scope = scopes.getStore();
  if (!scope) return;
  scope.signal.throwIfAborted();
  if (scope.finished || env?.HOME !== scope.home) throw new Error('Invalid private agent scope');
  return scope.children;
}

export function privateAgentEnv(engine: string, home: string, source: NodeJS.ProcessEnv, windows: boolean) {
  const path = windows ? win32 : posix;
  const dir = (name: string) => path.join(home, name);
  const lookup = (name: string) => windows
    ? Object.entries(source).find(([key]) => key.toUpperCase() === name)?.[1] : source[name];
  const search = (lookup('PATH') ?? '').split(path.delimiter)
    .map(entry => windows ? entry.replace(/^"(.*)"$/, '$1') : entry)
    .filter(entry => windows ? /^[a-z]:[\\/]/i.test(entry) : posix.isAbsolute(entry));
  const env: Record<string, string> = {
    HOME: home, PATH: search.join(path.delimiter),
    XDG_CONFIG_HOME: dir('.config'), XDG_CACHE_HOME: dir('.cache'), XDG_DATA_HOME: dir('data'),
    XDG_STATE_HOME: dir('state'), XDG_RUNTIME_DIR: dir('run'),
    XDG_CONFIG_DIRS: dir('.config'), XDG_DATA_DIRS: dir('data'),
    TMPDIR: dir('tmp'), TMP: dir('tmp'), TEMP: dir('tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  };
  if (windows) {
    const root = lookup('SYSTEMROOT');
    if (!root || !/^[a-z]:[\\/]/i.test(root)) throw new Error('Missing Windows system directory');
    if (!/^[a-z]:[\\/]/i.test(home)) throw new Error('Private agent requires a local profile drive');
    Object.assign(env, {
      SystemRoot: root, WINDIR: root, ComSpec: win32.join(root, 'System32', 'cmd.exe'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
      APPDATA: dir('AppData/Roaming'), LOCALAPPDATA: dir('AppData/Local'),
    });
  }
  if (engine === 'codex') env.CODEX_HOME = dir('.codex');
  if (engine === 'claude-code' || engine === 'claude') env.CLAUDE_CONFIG_DIR = dir('.claude');
  return env;
}

/** One trusted driver invocation. Only explicitly provisioned private credentials are eligible. */
export async function withPrivateAgent<T>(engine: string, signal: AbortSignal,
  run: (env: Record<string, string>) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const source = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const file = process.env.YURI_PRIVATE_CREDENTIALS_FILE;
  const root = resolve(tmpdir());
  if (Date.now() >= nextSweep) {
    nextSweep = Date.now() + 60 * 60 * 1000;
    await sweepPrivateAgents(root).catch(() => undefined);
  }
  const home = await mkdtemp(join(root, 'yuri-agent-'));
  const scope: Scope = { home, signal, children: new Set(), finished: false };
  const stop = () => { for (const close of scope.children) void close(); };
  try {
    const uid = process.getuid?.();
    if (uid !== undefined) {
      const { dev, ino } = await lstat(home);
      await writeFile(join(home, ownerFile), JSON.stringify({
        version: 1, home, uid, dev, ino, pid: process.pid, created: Date.now(),
      }), { flag: 'wx', mode: 0o600 });
    }
    const env = privateAgentEnv(engine, home, source, process.platform === 'win32');
    const dirs = [join(home, 'logs')];
    for (const key of ['APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
      'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
      if (env[key]) dirs.push(env[key]);
    }
    for (const dir of dirs) await mkdir(dir, { recursive: true, mode: 0o700 });
    await authorize(engine, env, file);
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    const result = await scopes.run(scope, run, env);
    signal.throwIfAborted();
    return result;
  } finally {
    scope.finished = true;
    signal.removeEventListener('abort', stop);
    await Promise.all([...scope.children].map(close => close()));
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
