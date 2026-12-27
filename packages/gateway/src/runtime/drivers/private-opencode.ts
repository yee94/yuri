import { lstat, realpath, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isRecord } from '../../core/values.ts';
import { withPrivateAgent } from '../../plugins/private-agent.ts';
import type { RunTurn } from '../agent-turn.ts';
import { spawnAgentProcess, spawnTransport } from './acp.ts';
import { acpRunner } from './antigravity.ts';
import { resolveTerminalCommand } from './terminal-command.ts';

// OpenCode reads machine policies even with project discovery disabled. Do not override them.
async function checkHost() {
  if (process.platform !== 'darwin') throw new Error('Unverified private OpenCode platform');
  for (const path of ['/Library/Application Support/opencode', '/Library/Managed Preferences/ai.opencode.managed.plist',
    join('/Library/Managed Preferences', userInfo().username, 'ai.opencode.managed.plist')]) {
    try { await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    throw new Error('Private OpenCode unavailable with managed configuration');
  }
}

async function verifiedBinary(env: Readonly<Record<string, string>>, signal: AbortSignal) {
  const override = process.env.YURI_PRIVATE_OPENCODE_BIN;
  if (override !== undefined && !isAbsolute(override)) throw new Error('Invalid private OpenCode executable');
  const resolved = resolveTerminalCommand(override ?? 'opencode', [], env);
  if (!resolved) throw new Error('OpenCode unavailable');
  const binary = await realpath(resolved.command);
  const { child, close } = spawnAgentProcess({ command: binary, args: ['--version'], isolatedEnv: env }, env.HOME);
  const timer = setTimeout(() => void close(true), 8000);
  try {
    let version = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (version.length < 128) version += chunk;
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal.throwIfAborted();
    if (status !== 0 || version.length >= 128 || version.trim() !== 'opencode v2.6.7') throw new Error('Private OpenCode requires verified CLI 2.6.7');
    return binary;
  } finally {
    clearTimeout(timer);
    await close(true);
  }
}

async function verifyModel(baseURL: string, apiKey: string, id: string, signal: AbortSignal) {
  const url = `${baseURL}/models`;
  const options = { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) } as const;
  try {
    // A public catalog proves nothing about the credential. Never send a prompt to probe access.
    const anonymous = await fetch(url, options);
    await anonymous.body?.cancel();
    if (anonymous.status !== 401 && anonymous.status !== 403) throw new Error();
    const response = await fetch(url, { ...options, headers: { authorization: `Bearer ${apiKey}` } });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error();
    }
    const catalog: unknown = await response.json();
    if (!isRecord(catalog) || !Array.isArray(catalog.data) || !catalog.data.some(row => isRecord(row) && row.id === id)) {
      throw new Error();
    }
  } catch {
    signal.throwIfAborted();
    throw new Error('Private OpenCode authentication or model unavailable');
  }
}

async function prepare(env: Readonly<Record<string, string>>, signal: AbortSignal, target?: string) {
  const { YURI_OPENCODE_MODEL: model, YURI_OPENCODE_BASE_URL: baseURL, YURI_OPENCODE_API_KEY: apiKey, ...profile } = env;
  if (!model || !baseURL || !apiKey) throw new Error('Private OpenCode credentials unavailable');
  if (target !== undefined && target !== model) throw new Error('Requested private OpenCode model unavailable');
  const command = await verifiedBinary(profile, signal);
  const provider = model.split('/')[0]!;
  const id = model.slice(provider.length + 1);
  await verifyModel(baseURL, apiKey, id, signal);
  const settings = { model, providers: { [provider]: { package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL, apiKey: '{env:YURI_OPENCODE_API_KEY}' }, models: { [id]: { name: id } } } } };
  return { command, settings };
}

/** Check the CLI and the authenticated model catalog without creating a session or opening the project. */
export async function privateOpenCodeAvailable(model?: string): Promise<boolean> {
  try {
    await checkHost();
    const signal = AbortSignal.timeout(14_000);
    await withPrivateAgent('opencode', signal, env => prepare(env, signal, model));
    return true;
  } catch {
    return false;
  }
}

export const runPrivateOpenCode: RunTurn = async turn => {
  const { extensions } = turn;
  if (!extensions) throw new Error('Private OpenCode requires an extension plan');
  if (extensions.developer) throw new Error('OpenCode ACP developer instructions unavailable');
  turn.signal.throwIfAborted();
  extensions.signal.throwIfAborted();
  await checkHost();
  // acpRunner's withAcpSession owns withPrivateAgent and the authenticated withAgentMcp lease.
  const run = acpRunner('opencode', { async privateOpenCode(env, signal) {
    const { command, settings } = await prepare(env, signal, turn.model);
    const instructions = join(env.HOME!, 'instructions.md');
    if (extensions.system) await writeFile(instructions, extensions.system, { mode: 0o600, flag: 'wx' });
    const config = {
      ...settings, snapshots: false, update: 'disable', instructions: extensions.system ? [instructions] : [],
    };
    return spawnTransport({ command, args: ['acp'], isolatedEnv: {
      ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    } }, env.HOME);
  } });
  return run({ ...turn, resume: undefined, extensions: { ...extensions, system: '' } });
};
