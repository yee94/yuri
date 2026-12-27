/** bun packages/gateway/scripts/agent-plugin-e2e.ts [codex|claude-code ...]
 * Real gateway and CLI processes. Both provider protocols terminate on loopback.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { GatewayServerController } from '../src/server.ts';
import type { BuiltinMessage, BuiltinSessionInfo } from '../src/runtime/drivers/builtin-engine.ts';

type Engine = 'codex' | 'claude-code';
type Phase = 'allow' | 'deny' | 'revoke' | 'disabled' | 'native';
type Plugin = { id: string; enabled: boolean; revision: string; source: string; engines: string[] };
type Permission = { id: string; sessionID: string; action: string; resources: string[] };
type Block = { type: string; role?: string; content?: Block[] | string; output?: unknown; text?: string;
  tool_use_id?: string; call_id?: string; is_error?: boolean };
type Payload = { model: string; tools?: { name?: string }[]; input?: Block[]; messages?: Block[]; system?: unknown };
const tool = 'e2e_read_probe';
const pluginID = 'e2e-probe';
const pluginRoute = 'yuri/agent-plugins';
const local = '127.0.0.1';
const uuid = () => crypto.randomUUID();
const check: (ok: unknown, reason: string) => asserts ok = (ok, reason) => {
  if (!ok) throw new Error(reason);
};

// Only repeat text actually received from the CLI. The response encoder never sees the manifest.
function stream(codex: boolean, model: string, name: string | undefined, reject: boolean, text: string) {
  let body = '';
  const send = (type: string, fields: object) => {
    body += `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
  };
  const args = JSON.stringify({ query: reject ? 'invalid' : 'ping' });
  if (codex) {
    const item = name
      ? { id: 'fc_1', type: 'function_call', call_id: 'call_1', name, arguments: args, status: 'completed' }
      : { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    const response = { id: `resp_${uuid()}`, object: 'response', model, output: [] };
    send('response.created', { response });
    send('response.output_item.added', { output_index: 0, item: { ...item, arguments: '', content: [], status: 'in_progress' } });
    if (!name) send('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: text });
    send('response.output_item.done', { item, output_index: 0 });
    send('response.completed', { response: { ...response, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } });
  } else {
    send('message_start', { message: { id: `msg_${uuid()}`, type: 'message', model, role: 'assistant', content: [],
      usage: { input_tokens: 5, output_tokens: 0 } } });
    send('content_block_start', { index: 0, content_block: name
      ? { type: 'tool_use', id: 'toolu_1', name, input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: name ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: name ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
    send('message_stop', {});
  }
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

async function verify(engine: Engine, root: string, executable: string, stop: AbortSignal) {
  const codex = engine === 'codex';
  const directory = path.join(root, 'project');
  const other = path.join(root, 'other');
  const home = path.join(root, 'native');
  const bin = path.join(root, 'bin');
  const temp = path.join(root, 'tmp');
  const dataDir = path.join(root, 'data');
  const command = codex ? 'codex' : 'claude';
  const model = { providerID: `yuri-cli-${engine}`, id: codex ? 'gpt-5.4' : 'claude-sonnet-4-6' };
  const toolName = codex ? tool : `mcp__yuri__${tool}`;
  const value = uuid();
  const marker = `instruction-${uuid()}`;
  const privateKey = uuid();
  const nativeKey = uuid();
  const signal = AbortSignal.any([stop, AbortSignal.timeout(90_000)]);
  const requests = { allow: 0, deny: 0, revoke: 0, disabled: 0, native: 0 };
  const queries = new Map<Phase, string>();
  for (const phase of Object.keys(requests) as Phase[]) queries.set(phase, `${phase}-${uuid()}`);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let failure: unknown;
  let gateway: GatewayServerController | undefined;
  let native: Promise<void> | undefined;
  const cancel = new AbortController();
  const provider = Bun.serve({ hostname: local, port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== (codex ? '/v1/responses' : '/v1/messages')) return new Response('{}', { status: 404 });
    try {
      const payload: Payload = await req.json();
      const raw = JSON.stringify(payload);
      const phase = [...queries].find(([, query]) => raw.includes(query))?.[0];
      check(phase, 'Unknown provider query');
      const count = ++requests[phase];
      const control = phase === 'native' || phase === 'disabled';
      const auth = codex ? req.headers.get('authorization')?.replace(/^Bearer /, '') : req.headers.get('x-api-key');
      check(auth === (control ? nativeKey : privateKey), `${phase} credential mismatch`);
      check(!raw.includes(privateKey) && !raw.includes(nativeKey), 'Credential in model payload');
      if (control) {
        check(![tool, marker, value].some(s => raw.includes(s)), `${phase} leaked plugin state`);
        return stream(codex, payload.model, undefined, false, 'control-ok');
      }
      const instructions = codex ? payload.input?.filter(block => block.role === 'developer') : payload.system;
      check(JSON.stringify(instructions ?? []).includes(marker), `${phase} missing instruction`);
      check(payload.tools?.filter(t => t.name === toolName).length === 1, `${phase} missing or duplicate tool`);
      const blocks = codex ? payload.input : payload.messages?.flatMap(m => Array.isArray(m.content) ? m.content : []);
      const result = blocks?.find(b => codex ? b.type === 'function_call_output' && b.call_id === 'call_1'
        : b.type === 'tool_result' && b.tool_use_id === 'toolu_1');
      if (count === 1) {
        check(!result && !raw.includes(value), 'Tool result present before invocation');
        if (phase === 'revoke') await held;
        return stream(codex, payload.model, toolName, phase === 'deny', '');
      }
      check(count === 2 && result && phase !== 'revoke', `${phase} unexpected model request`);
      const output = codex ? result.output : result.content;
      const text = Array.isArray(output) ? output.map(part => part.text).join('') : String(output);
      if (phase === 'deny') {
        check(!raw.includes(value) && (codex ? text.includes('Tool call failed') : result.is_error), 'Invalid input was not denied');
        return stream(codex, payload.model, undefined, false, 'denied');
      }
      check(text === value, 'Tool output mismatch');
      return stream(codex, payload.model, undefined, false, text);
    } catch (error) {
      failure ??= error;
      return new Response('{}', { status: 400 });
    }
  } });
  try {
    const baseURL = `http://${local}:${provider.port}${codex ? '/v1' : ''}`;
    const credentials = path.join(root, 'credentials.json');
    const codexHome = path.join(home, '.codex');
    const claudeHome = path.join(home, '.claude');
    for (const dir of [directory, other, bin, temp, dataDir, codexHome, claudeHome]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Keep automatic title generation from starting an unrelated model request.
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ sessionTitleRefreshEnabled: false }));
    fs.writeFileSync(credentials, JSON.stringify({ version: 1, engines: { [engine]: { apiKey: privateKey, baseURL } } }), { mode: 0o600 });
    if (codex) fs.writeFileSync(path.join(codexHome, 'config.toml'), `model_provider = "fixture"
cli_auth_credentials_store = "file"
mcp_oauth_credentials_store = "file"
[model_providers.fixture]
name = "fixture"
wire_api = "responses"
env_key = "OPENAI_API_KEY"
base_url = "${baseURL}"
`);
    // The private launcher replaces the entire environment. Check its endpoint before executing any CLI.
    const envURL = codex ? 'OPENAI_BASE_URL' : 'ANTHROPIC_BASE_URL';
    const envKey = codex ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
    const proxy = 'http://127.0.0.1:1';
    fs.writeFileSync(path.join(bin, command), `#!/bin/sh
set -eu
if [ "$1" != '--version' ]; then
  [ "$${envURL}" = '${baseURL}' ] && [ -n "$${envKey}" ] || exit 78
fi
export HTTPS_PROXY=${proxy} HTTP_PROXY=${proxy} NO_PROXY=127.0.0.1,localhost
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
exec '${executable.replaceAll("'", "'\\''")}' "$@"
`, { mode: 0o700 });
    Object.assign(process.env, {
      PATH: [bin, ...searchPath].join(path.delimiter), HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
      CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome, XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'),
      YURI_PRIVATE_CREDENTIALS_FILE: credentials, [envURL]: baseURL, [envKey]: nativeKey,
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost', NODE_ENV: 'test',
    });
    process.chdir(directory);
    const version = execFileSync(command, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).match(/\d+\.\d+\.\d+/)?.[0];
    check(version, 'Cannot identify CLI version');
    console.log(`${engine} ${version} starting`);
    const { startGatewayServer } = await import('../src/server.ts');
    const uiPassword = uuid();
    gateway = await startGatewayServer({ host: local, port: 0, dataDir, uiPassword, runtime: 'test',
      opencodeMode: 'builtin', opencodeWorkspaceDir: directory, attachSignals: false, listen: true });
    const origin = `http://${local}:${gateway.getPort()}/api/`;
    async function anonymous(route: string, body?: object) {
      const response = await fetch(origin + route, { signal, redirect: 'error', credentials: 'omit',
        ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
      await response.body?.cancel();
      check(response.status === 401 || response.status === 403, `Anonymous request returned ${response.status}`);
      return response.status;
    }
    const readStatus = await anonymous(`${pluginRoute}?directory=${encodeURIComponent(directory)}`);
    const login = await fetch(new URL('/auth/session', origin), { method: 'POST', signal, redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: uiPassword }) });
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    await login.body?.cancel();
    check(login.ok && cookie, `Host login failed (HTTP ${login.status})`);
    async function api<T = unknown>(route: string, body?: object): Promise<T> {
      if (failure) throw failure;
      const response = await fetch(origin + route, { signal, redirect: 'error',
        headers: { cookie, 'content-type': 'application/json' },
        ...(body && { method: 'POST', body: JSON.stringify(body) }) });
      const json = await response.json().catch(() => undefined);
      check(response.ok, `${route.split('?')[0]} HTTP ${response.status} ${/^PLUGIN_[A-Z_]+$/.test(json?.error) ? json.error : ''}`);
      return json?.data;
    }
    await api('projects', { path: other });
    const manifest = { apiVersion: 1, id: pluginID, name: 'E2E probe', version: '1', engines: [engine],
      instructions: [{ channel: codex ? 'developer' : 'system', required: true, content: marker }],
      methods: [{ id: 'read', access: 'read', result: value, outputSchema: { type: 'string' },
        inputSchema: { type: 'object', properties: { query: { type: 'string', enum: ['ping'] } }, required: ['query'], additionalProperties: false } }],
      tools: [{ name: tool, description: 'Read probe', method: 'read' }] };
    const writeStatus = await anonymous(`${pluginRoute}/install`, { directory, manifest });
    const installed = await api<Plugin>(`${pluginRoute}/install`, { directory, manifest });
    check(installed?.id === pluginID && !installed.enabled && installed.source === 'installed' && installed.engines.includes(engine), 'Install failed');
    console.log(`${engine} anonymous GET ${readStatus}, POST ${writeStatus}, authenticated install PASS`);
    const ref = { directory, id: pluginID, revision: installed.revision };
    const lookup = async (dir: string) => (await api<Plugin[]>(`${pluginRoute}?directory=${encodeURIComponent(dir)}`)).find(p => p.id === pluginID);
    async function enable(enabled: boolean) {
      await api(`${pluginRoute}/enable`, { ...ref, enabled });
      check((await lookup(directory))?.enabled === enabled && (await lookup(other))?.enabled === false, 'Directory grant mismatch');
    }
    await enable(true);
    async function turn(phase: Exclude<Phase, 'native'>) {
      const { id } = await api<BuiltinSessionInfo>('session', { model, location: { directory }, title: `Probe ${phase}` });
      const route = `session/${id}`;
      const receipt = await api<BuiltinMessage>(`${route}/prompt`, { text: queries.get(phase) });
      check(receipt?.id, 'Missing prompt receipt');
      let revoked = false;
      let approvals = 0;
      for (;;) {
        if (phase === 'revoke' && requests.revoke && !revoked) {
          await enable(false);
          revoked = true;
          release();
        }
        const pending = await api<Permission[]>(`${route}/permission`);
        for (const p of pending) {
          check(!codex && !revoked && phase !== 'disabled' && ++approvals === 1 && p.sessionID === id && p.action === engine &&
            p.resources.length === 1 && p.resources[0]?.startsWith(`${toolName} `), 'Unexpected permission');
          await api(`${route}/permission/${p.id}/reply`, { decision: 'once' });
        }
        const session = await api<BuiltinSessionInfo>(route);
        if (session.outcome) {
          check(session.model?.providerID === model.providerID && session.model.id === model.id, 'Wrong terminal');
          const messages = await api<BuiltinMessage[]>(`${route}/message?order=asc`);
          const reply = messages.find(m => m.type === 'assistant');
          check(messages[0]?.id === receipt.id && !JSON.stringify(messages).includes(marker), 'Unexpected visible history');
          const text = reply?.content?.map(p => p.text).join('');
          const calls = reply?.content?.filter(p => p.type === 'tool') ?? [];
          if (phase === 'revoke') {
            check(revoked && session.outcome !== 'succeeded' && !calls.length && !JSON.stringify(messages).includes(value), 'Revoked turn continued');
          } else {
            check(session.outcome === 'succeeded' && !reply?.error, `${phase} turn ${session.outcome}`);
            check(text === (phase === 'allow' ? value : phase === 'deny' ? 'denied' : 'control-ok'), `${phase} reply mismatch`);
            check(phase === 'disabled' ? !calls.length : calls.length === 1 && calls[0]?.state.status === (phase === 'deny' ? 'error' : 'completed'), `${phase} tool history mismatch`);
          }
          console.log(`${engine} ${phase} PASS (${session.outcome}, ${approvals} approvals)`);
          return;
        }
        await Bun.sleep(75);
      }
    }
    const driver = codex ? (await import('../src/runtime/drivers/codex.ts')).runCodex
      : (await import('../src/runtime/drivers/claude-code.ts')).runClaudeCode;
    let resume: string | undefined;
    async function control() {
      let text = '';
      const result = await driver({ directory, model: model.id, prompt: queries.get('native')!, images: [], resume,
        signal: AbortSignal.any([signal, cancel.signal]), approve: async () => false,
        onTool() { throw new Error('Unexpected native tool'); }, onText(delta) { text += delta; } });
      check(text === 'control-ok' && result.resume && (!resume || result.resume === resume), 'Native control failed');
      resume = result.resume;
    }
    function nativeFiles() {
      return fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
        const file = path.join(entry.parentPath, entry.name);
        const data = fs.readFileSync(file);
        check(![marker, value, privateKey, tool].some(s => data.includes(s)), 'Plugin data in native profile');
        return `${file}:${createHash('sha256').update(data).digest('hex')}`;
      }).sort().join('\n');
    }
    native = control();
    await Promise.all([native, turn('allow')]);
    const before = nativeFiles();
    await turn('deny');
    await turn('revoke');
    check(nativeFiles() === before, 'Private turn changed native profile');
    await turn('disabled');
    await control();
    nativeFiles();
    await api(`${pluginRoute}/uninstall`, ref);
    check(!await lookup(directory), 'Uninstall failed');
    check(requests.allow === 2 && requests.deny === 2 && requests.revoke === 1 && requests.disabled === 1 && requests.native === 2, 'Request count mismatch');
    check(!fs.readdirSync(directory).length && !fs.readdirSync(temp).some(name => /^yuri-(agent|mcp)-/.test(name)), 'Unexpected files');
    console.log(`${engine} native new/resume, credentials, directory scope and uninstall PASS`);
  } finally {
    release();
    cancel.abort();
    await native?.catch(() => {});
    try { await gateway?.stop(); } finally { await provider.stop(true); }
  }
}

const searchPath = (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute);
const cwd = process.cwd();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-e2e-'));
const shutdown = new AbortController();
const abort = () => shutdown.abort();
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
try {
  const engines = process.argv.length > 2 ? process.argv.slice(2) : ['codex', 'claude-code'];
  for (const engine of new Set(engines)) {
    check(engine === 'codex' || engine === 'claude-code', 'Expected codex or claude-code');
    shutdown.signal.throwIfAborted();
    for (const key of Object.keys(process.env)) delete process.env[key];
    const executable = Bun.which(engine === 'codex' ? 'codex' : 'claude', { PATH: searchPath.join(path.delimiter) });
    check(executable, `Missing ${engine} CLI`);
    await verify(engine, path.join(scratch, engine), executable, shutdown.signal);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message.replaceAll(scratch, '<temp>') : 'Probe failed');
  process.exitCode = 1;
} finally {
  process.chdir(cwd);
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  process.off('SIGINT', abort);
  process.off('SIGTERM', abort);
}
