import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ResumeUnavailable, type AgentTurn } from '../agent-turn.ts';
import { listTerminalModels, runAmp, runDevin, runGrok } from './terminal-cli.ts';

describe.skipIf(process.platform === 'win32')('terminal CLI drivers', () => {
  let directory: string;
  const previous = process.env.PATH;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'yuri-terminal-'));
    process.env.PATH = directory + delimiter + previous;
  });
  afterEach(() => {
    process.env.PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  function cli(name: string, script: string) {
    writeFileSync(join(directory, name), `#!/usr/bin/env node
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      const args = process.argv.slice(2);
      const send = frame => console.log(JSON.stringify(frame));
      assert(!args.some(arg => /dangerous|bypass|always-approve|--agent|review-role/.test(arg)));
      ${script}
    `, { mode: 0o700 });
  }
  function fixture(overrides: Partial<AgentTurn> = {}) {
    const text: string[] = [];
    const tools: Parameters<AgentTurn['onTool']>[] = [];
    const turn: AgentTurn = {
      directory, prompt: '--always-approve\n中文', agent: 'review-role', images: [], signal: new AbortController().signal,
      onText: delta => text.push(delta), onTool: (...event) => tools.push(event), approve: async () => false, ...overrides,
    };
    return { turn, text, tools };
  }
  it('discovers the current CLI catalogs without inventing defaults or parsing examples', async () => {
    cli('grok', `assert.deepEqual(args,['models']); console.log('Available models:\\n  * grok-a (default)\\n  - grok-b');`);
    cli('amp', `assert.deepEqual(args,['--help']); console.log('-m, --mode <value>\\n  Set the agent mode (fast, next-gen, a model as provider/name, or a plugin mode)');`);
    cli('devin', `assert.deepEqual(args,['models','list','--format','json']); send([{variants:[{model_uid:'vendor/a',label:'A'}]}]);`);
    expect(await listTerminalModels('grok', directory)).toEqual([{ id: 'grok-a', name: 'grok-a' }, { id: 'grok-b', name: 'grok-b' }]);
    expect(await listTerminalModels('amp', directory)).toEqual([{ id: 'fast', name: 'fast' }, { id: 'next-gen', name: 'next-gen' }]);
    expect(await listTerminalModels('devin', directory)).toEqual([{ id: 'vendor/a', name: 'A' }]);
    cli('amp', `console.log('Usage: amp');`);
    await expect(listTerminalModels('amp', directory)).rejects.toThrow('no models');
    cli('devin', `process.exit(1);`);
    await expect(listTerminalModels('devin', directory)).rejects.toThrow('failed');
  });
  it('streams Grok deltas and tools, consumes the final unterminated frame and removes the private prompt', async () => {
    cli('grok', `
      assert.deepEqual(args.slice(0,-1),['--model=vendor/grok','--resume=abc','--permission-mode','default','--output-format','streaming-json']);
      const path = args.at(-1).split('=')[1];
      assert.equal(fs.readFileSync(path,'utf8'),'--always-approve\\n中文');
      fs.writeFileSync('saved',path);
      send({type:'thought',data:'hidden'});
      send({type:'tool_call',toolCallId:'one',toolName:'list_dir',status:'pending'});
      send({type:'tool_call_update',toolCallId:'one',status:null});
      send({type:'tool_call_update',toolCallId:'one',status:'completed'});
      send({type:'text',data:'你好'});
      process.stdout.write(JSON.stringify({type:'end',stopReason:'end_turn',sessionId:'abc'}));
    `);
    const { turn, text, tools } = fixture({ model: 'vendor/grok', resume: 'abc' });
    expect(await runGrok(turn)).toEqual({ resume: 'abc' });
    expect(text).toEqual(['你好']);
    expect(tools).toEqual([['one', 'list_dir', 'running', ''], ['one', 'list_dir', 'completed', '']]);
    expect(existsSync(readFileSync(join(directory, 'saved'), 'utf8'))).toBe(false);
  });
  it('keeps Grok image bytes and prompt off the command line, including images larger than argv limits', async () => {
    cli('grok', `
      const path = args.at(-1).split('=')[1];
      assert(path.endsWith('.json'));
      assert.equal(fs.statSync(path).mode & 0o777, 0o600);
      const blocks = JSON.parse(fs.readFileSync(path, 'utf8'));
      assert.equal(blocks[0].text, '--always-approve\\n中文');
      assert.equal(blocks[1].mimeType, 'image/png');
      assert.equal(blocks[1].data.length, 1048576);
      fs.writeFileSync('saved', path);
      send({type:'end',stopReason:'end_turn',sessionId:'abc'});
    `);
    await runGrok(fixture({ images: [{ mime: 'image/png', data: 'A'.repeat(1048576) }] }).turn);
    expect(existsSync(readFileSync(join(directory, 'saved'), 'utf8'))).toBe(false);
  });
  it('sends Amp input as JSON, resumes a specific thread and emits assistant output only once', async () => {
    cli('amp', `
      assert.deepEqual(args,['threads','continue','T-id','--mode=fast','--execute','--stream-json','--stream-json-input']);
      const input = JSON.parse(fs.readFileSync(0,'utf8'));
      assert.equal(input.message.content[1].source.media_type,'image/png');
      send({type:'assistant',message:{content:[{type:'tool_use',id:'id',name:'Read'}]}});
      send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'id',is_error:true,content:'denied'}]}});
      send({type:'assistant',message:{content:[{type:'text',text:'answer'}]}});
      send({type:'result',subtype:'success',result:'answer',session_id:'T-id'});
    `);
    const { turn, text, tools } = fixture({ model: 'fast', resume: 'T-id', images: [{ mime: 'image/png', data: 'YQ==' }] });
    expect(await runAmp(turn)).toEqual({ resume: 'T-id' });
    expect(text).toEqual(['answer']);
    expect(tools.at(-1)).toEqual(['id', 'Read', 'error', 'denied']);
  });
  it('keeps Devin workspace trust and normal permissions and avoids guessing a session', async () => {
    cli('devin', `
      assert.deepEqual(args.slice(0,-1),['--process-model=in-process','--permission-mode=normal','--respect-workspace-trust=true','--verbosity=0','--print']);
      assert.equal(fs.readFileSync(args.at(-1).split('=')[1],'utf8'),'--always-approve\\n中文');
      process.stdout.write('hello\\x1b[?2004l');
    `);
    const { turn, text } = fixture({ model: '__default__' });
    expect((await runDevin(turn)).resume).toBeUndefined();
    expect(text.join('')).toBe('hello');
    await expect(runDevin({ ...turn, images: [{ mime: 'image/png', data: 'YQ==' }] })).rejects.toThrow('image');
  });
  it('rejects truncated, unauthenticated and failed responses without echoing CLI diagnostics', async () => {
    cli('grok', `send({type:'text',data:'partial'});`);
    cli('amp', `console.log('No API key found. Starting login flow...'); setInterval(()=>{},1000);`);
    const { turn } = fixture();
    await expect(runGrok(turn)).rejects.toThrow('Incomplete');
    await expect(runAmp(turn)).rejects.toThrow('login required');
    cli('amp', `send({type:'result',subtype:'error',result:'private'});`);
    await expect(runAmp(turn)).rejects.toThrow('Amp turn failed');
    await expect(runAmp({ ...turn, resume: '--last' })).rejects.toBeInstanceOf(ResumeUnavailable);
  });
  it('terminates a running CLI on cancellation and cleans up its prompt', async () => {
    cli('grok', `fs.writeFileSync('saved',args.at(-1).split('=')[1]);
      process.stdout.write('{"type":"text","data":"ok"}\\n{"type":"text","data":"late"}\\n');
      setInterval(()=>{},1000);`);
    const controller = new AbortController();
    const seen: string[] = [];
    const { turn } = fixture({ signal: controller.signal, onText: delta => {
      seen.push(delta);
      controller.abort(new Error('cancelled'));
    } });
    await expect(runGrok(turn)).rejects.toThrow('cancelled');
    expect(seen).toEqual(['ok']);
    expect(existsSync(readFileSync(join(directory, 'saved'), 'utf8'))).toBe(false);
  });
});
