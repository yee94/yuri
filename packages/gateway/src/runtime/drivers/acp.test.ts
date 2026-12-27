import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnAgentProcess, spawnTransport } from './acp.ts';
import { runAntigravity, runOpenCode } from './antigravity.ts';
import { runClaudeCode } from './claude-code.ts';
import { runCodex } from './codex.ts';

const privateEnv = { YURI_TEST_PRIVATE: 'marker', OPENCODE_SERVER_PASSWORD: 'marker', OPENCODE_PASSWORD: 'marker' };

it('drains final output without waiting indefinitely for an orphan holding stdout', async () => {
  const script = `
    const orphan = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3500)'], {
      detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'ignore']
    });
    orphan.unref();
    console.log(orphan.pid);
  `;
  const { child, close } = spawnAgentProcess({ command: process.execPath, args: ['-e', script] }, undefined);
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const closed = close();
  await exited;
  const start = Date.now();
  try {
    await closed;
    expect(Number(output.trim())).toBeGreaterThan(1);
    expect(Date.now() - start).toBeLessThan(2500);
  } finally {
    const pid = Number(output.trim());
    if (pid > 1) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
    }
  }
});

it('filters ACP overrides after merging and preserves ordinary configuration', async () => {
  const script = `console.log(process.env.KEEP_ME === 'present' && !${JSON.stringify(Object.keys(privateEnv))}.some(k => k in process.env))`;
  const transport = spawnTransport({ command: process.execPath, args: ['-e', script], env: { ...privateEnv, KEEP_ME: 'present' } }, undefined);
  let response = '';
  transport.onData(data => { response += data; });
  await transport.close();
  expect(response.trim()).toBe('true');
});

// The tool deliberately keeps stdout open after its parent exits. It must never
// survive the cancelled turn and write into a subsequent turn's directory.
const fixture = `#!/usr/bin/env node
const fs = require('node:fs');
const name = require('node:path').basename(process.argv[1]);
const send = frame => console.log(JSON.stringify(frame));
if (${JSON.stringify(Object.keys(privateEnv))}.some(k => k in process.env)) process.exit(7);
function ready() {
  const tool = require('node:child_process').spawn(process.execPath, ['-e', \`
    process.on('SIGTERM', () => {});
    process.send('ready');
    setTimeout(() => require('node:fs').writeFileSync('late', 'bad'), 350);
  \`], {stdio:['ignore','inherit','ignore','ipc']});
  tool.once('message', () => {
    fs.writeFileSync('pids', [process.pid,tool.pid].join(','));
    if (name === 'claude') {
      send({type:'assistant',message:{content:[{type:'tool_use',id:'t',name:'Read'}]}});
      send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'t',content:[{type:'image',source:{type:'base64',media_type:'image/png',data:'YQ=='}}]}]}});
    } else if (name === 'codex') {
      send({method:'item/completed',params:{threadId:'s',turnId:'t',item:{type:'imageGeneration',id:'g',status:'completed',result:'YQ=='}}});
    } else {
      send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'image',mimeType:'image/png',data:'YQ=='}}}});
    }
  });
}
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  if (method === 'initialize') send({id,result:{}});
  if (method === 'thread/start') send({id,result:{...params,thread:{id:'s'},sandbox:{type:'readOnly'}}});
  if (method === 'turn/start') send({id,result:{turn:{id:'t'}}});
  if (method === 'session/new') send({id,result:{sessionId:'s',configOptions:[{id:'mode',currentValue:'default'}]}});
  if (name === 'claude' || method === 'turn/start' || method === 'session/prompt') ready();
  if (method === 'session/cancel' || method === 'turn/interrupt') {
    fs.writeFileSync('interrupted', method);
    if (name !== 'opencode') process.exit(0);
  }
});`;

describe.skipIf(process.platform === 'win32')('stdio driver process ownership', () => {
  for (const [command, run] of Object.entries({ claude: runClaudeCode, codex: runCodex, agy: runAntigravity, opencode: runOpenCode })) {
    it(`${command} filters inherited credentials, delivers images and waits for the process tree`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'agent-exit-'));
      const controller = new AbortController();
      const images: string[][] = [];
      try {
        writeFileSync(join(directory, command), fixture, { mode: 0o700 });
        const overrides = { ...privateEnv, PATH: directory + delimiter + process.env.PATH };
        const original = Object.keys(overrides).map(key => [key, process.env[key]] as const);
        Object.assign(process.env, overrides);
        const result = (() => {
          try {
            return run({ directory, prompt: 'test', images: [], signal: controller.signal,
              onText() {}, onTool() {}, approve: async () => false,
              onImage(mime, data) { images.push([mime, data]); controller.abort(); },
            });
          } finally {
            for (const [key, value] of original) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          }
        })();
        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
        expect(images).toEqual([['image/png', 'YQ==']]);
        if (command !== 'claude') expect(existsSync(join(directory, 'interrupted'))).toBe(true);
        const [pid, tool] = readFileSync(join(directory, 'pids'), 'utf8').split(',').map(Number);
        expect(() => process.kill(pid, 0)).toThrow();
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(() => process.kill(tool, 0)).toThrow();
        expect(existsSync(join(directory, 'late'))).toBe(false);
      } finally {
        controller.abort();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});
