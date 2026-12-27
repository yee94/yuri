/** Opt-in, uses the invoking user's authenticated CLIs and incurs real model usage. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { startGatewayServer } from '../src/server.ts';
import { engines, isEngine, engineProvider } from '../src/runtime/agent-turn.ts';
import type { BuiltinMessage } from '../src/runtime/drivers/builtin-engine.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-engine-'));
if (process.env.YURI_TEST_ISOLATE_OPENCODE === '1') process.env.XDG_DATA_HOME = path.join(root, 'xdg');
const directory = path.join(root, 'workspace');
fs.mkdirSync(directory);
const gateway = await startGatewayServer({
  host: '127.0.0.1', port: 0, dataDir: path.join(root, 'data'), runtime: 'test',
  opencodeMode: process.env.YURI_TEST_SHARED === '1' ? 'shared-service' : 'builtin', opencodeWorkspaceDir: directory, attachSignals: false,
});
async function request(route: string, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${gateway.getPort()}/api/${route}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(`${route} HTTP ${response.status} ${payload?.code ?? payload?._tag ?? ''}`);
  }
  return response;
}
const withImage = process.env.YURI_TEST_ENGINE_IMAGE === '1';
const editSvg = process.env.YURI_TEST_ENGINE_SVG === '1';
async function upload() {
  const bytes = fs.readFileSync(path.join(import.meta.dir, '../../nsh/assets/provider-logos/wafer.ai.png'));
  const response = await fetch(`http://127.0.0.1:${gateway.getPort()}/api/fs/prompt-attachments/sample`, {
    method: 'PUT', body: bytes, headers: { 'content-type': 'image/png', 'x-yuri-sha256': crypto.createHash('sha256').update(bytes).digest('hex') },
  });
  if (!response.ok) throw new Error(`Upload failed: ${response.status}`);
  return { uri: pathToFileURL((await response.json()).path).href, name: 'sample.png' };
}
async function turn(id: string, text: string, attach = false, step = 0) {
  const files = attach ? [await upload()] : [];
  const before = (await (await request(`session/${id}`)).json()).data.model;
  const admission = (await (await request(`session/${id}/prompt`, { text, files })).json()).data;
  if (!admission?.id) throw new Error('Missing prompt receipt');
  let messages: BuiltinMessage[];
  for (;;) {
    await request(`experimental/session/${id}/wait`, {});
    messages = (await (await request(`session/${id}/message?order=asc`)).json()).data;
    const active = (await (await request('session/active')).json()).data;
    const latest = (await (await request(`session/${id}`)).json()).data;
    const input = messages.findIndex(row => row.id === admission?.id);
    if (!Object.hasOwn(active, id) && (latest.outcome === 'failed' || latest.outcome === 'interrupted' || (input >= 0 && messages.slice(input + 1).some(row => row.type === 'assistant')))) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const inputIndex = messages.findIndex(item => item.id === admission?.id);
  const reply = inputIndex < 0 ? undefined : messages.slice(inputIndex + 1).findLast(item => item.type === 'assistant');
  const content = reply?.content?.map(part => part.text).join('') ?? '';
  const validSvg = /<svg\b[\s\S]*<\/svg>/.test(content) && ['circle', 'rect', 'line'].slice(0, step + 1).every(tag => content.includes(`<${tag} `)) && content.includes('orchid73');
  const ok = reply?.type === 'assistant' && !reply.error && reply.model?.id === before.id && reply.model?.providerID === before.providerID &&
    (editSvg ? validSvg : withImage ? /ring|circle|circular|round/i.test(content) : content.includes('ORCHID73'));
  const workers = reply?.content?.filter(part => part.type === 'tool' && part.name === 'task');
  console.log(reply?.model?.providerID, reply?.model?.id, ok ? 'PASS' : 'FAIL', reply?.error?.type ?? '', workers?.map(part => part.type === 'tool' && part.state.status));
  const expectedWorkers = text.startsWith('/delegate ') ? text.split(' ')[1]!.split(',').length : 0;
  if (!ok || (workers?.length ?? 0) !== expectedWorkers || workers?.some(part => part.type === 'tool' && part.state.status !== 'completed')) process.exitCode = 1;
  return ok;
}
async function verify() {
  const args = process.argv.slice(2);
  const chain = args.length ? args : ['claude-code', 'codex', 'antigravity'];
  const catalog: {id:string; available:boolean; reason?:string; models:{id:string}[]}[] = (await (await request(`engines?directory=${encodeURIComponent(directory)}`)).json()).data;
  for (const id of [...engines, 'opencode']) {
    const row = catalog.find(item => item.id === id);
    if (!row) throw new Error(`Missing engine: ${id}`);
    console.log(id, row.reason ?? 'available', row.models.length);
  }
  const modelFor = (value: string) => {
    const [id, ...parts] = value.split('=');
    if (id === 'opencode') {
      const [providerID, ...model] = (parts.join('=') || process.env.YURI_TEST_OPENCODE_MODEL || 'opencode/big-pickle').split('/');
      return { providerID, id: model.join('/') };
    }
    const row = catalog.find(item => item.id === id);
    if (!id || !isEngine(id) || !row?.available) throw new Error(`Unavailable engine: ${id}`);
    const model = parts.join('=') || '__default__';
    if (!row.models.some(item => item.id === model)) throw new Error(`Model unavailable for ${id}`);
    return { providerID: engineProvider(id), id: model };
  };
  if (process.env.YURI_TEST_CATALOG_ONLY === '1') {
    for (const row of catalog) if (row.available) console.log(row.id, row.models.slice(0, 8).map(item => item.id));
    return;
  }
  const { data: session } = await (await request('session', { model: modelFor(chain[0]!), location: { directory } })).json();
  for (const [index, terminal] of chain.entries()) {
    const model = modelFor(terminal);
    if (index) await request(`session/${session.id}/model`, { model });
    const saved = (await (await request(`session/${session.id}`)).json()).data.model;
    if (saved?.id !== model.id || saved?.providerID !== model.providerID) throw new Error('Model switch was not persisted');
    if (editSvg) {
      const task = index === 0 ? 'Return one SVG code snippet with a circle whose id is orchid73.' : `Modify the last SVG code snippet. Keep all existing elements and IDs and add a ${index === 1 ? 'rect' : 'line'} element.`;
      await turn(session.id, `${task} Output only complete SVG source. No tools.`, false, index);
      continue;
    }
    const ok = await turn(session.id, withImage ? 'Describe the shape of the central hole in the attached picture in English. Do not use tools.' : index ? 'Reply only with the original verification word. Do not use tools.' : 'The verification word is ORCHID73. Reply only with that word. Do not use tools.', withImage && !index);
    if (ok && !withImage && chain.indexOf(terminal) === index) await turn(session.id, 'Repeat the verification word only. Do not use tools.');
  }
  if (process.env.YURI_TEST_DELEGATE === '1') {
    await turn(session.id, '/delegate codex Repeat the verification word only. Do not use tools.');
    await turn(session.id, '/delegate claude-code,antigravity Repeat the verification word only. Do not use tools.');
  }
}
try {
  await verify();
} finally {
  await gateway.stop();
  fs.rmSync(root, { recursive: true, force: true });
}
