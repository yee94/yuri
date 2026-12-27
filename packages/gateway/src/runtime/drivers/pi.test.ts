import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResumeUnavailable, type AgentTurn } from '../agent-turn.ts';
import { listPiModels, runOmp, runPi } from './pi.ts';

const session = '01a2b282-344d-777e-964b-308a64e95b60';
const model = 'provider/org/model:exact';

describe.skipIf(process.platform === 'win32')('pi and omp stdio', () => {
  let directory: string;
  const directories: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function cli<T>(engine: 'pi' | 'omp', script: string, action: () => Promise<T>) {
    directory = mkdtempSync(join(tmpdir(), 'pi-driver-'));
    directories.push(directory);
    writeFileSync(join(directory, engine), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
const send = frame => console.log(JSON.stringify(frame));
${script}`, { mode: 0o700 });
    const path = process.env.PATH;
    try {
      process.env.PATH = directory + delimiter + path;
      return await action();
    } finally {
      process.env.PATH = path;
    }
  }

  function rpc(engine: 'pi' | 'omp', script: string, overrides: Partial<AgentTurn> = {}, init = '') {
    return cli(engine, `
assert.deepEqual(args.slice(0,2), ['--mode','rpc']);
assert(!args.includes('plan') && !args.includes('--approve') && !args.includes('yolo'));
if ('${engine}' === 'pi') {
  assert(require('node:fs').existsSync(args[args.indexOf('--extension')+1]));
} else assert.deepEqual(args.slice(-4), ['--cwd','.','--approval-mode','always-ask']);
const state = {sessionId:'${session}', messageCount:1, model:{provider:'provider',id:'org/model:exact'}};
${init}
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'get_state') {
    if ('${engine}' === 'pi' && !state.noGate) send({type:'extension_ui_request',method:'setStatus',statusKey:'yuri-approval',statusText:'ready'});
    return send({type:'response',command:'get_state',id:frame.id,success:true,data:state});
  }
  ${script}
});`, () => (engine === 'pi' ? runPi : runOmp)({
      directory, prompt: 'hello', images: [], signal: new AbortController().signal, agent: 'plan',
      onText() {}, onTool() {}, approve: async () => false, ...overrides,
    }));
  }

  const extensions = {
    tools: [{ name: 'probe', description: 'read probe', inputSchema: { type: 'object' } }],
    signal: new AbortController().signal, system: 'private system', developer: '', context: '',
    call: async () => 'ok',
  };

  function privateFile() {
    const dir = mkdtempSync(join(tmpdir(), 'pi-credentials-'));
    directories.push(dir);
    const file = join(dir, 'auth.json');
    const pi = { apiKey: crypto.randomUUID(), baseURL: 'https://example.org/v1', model: 'local' };
    writeFileSync(file, JSON.stringify({ version: 1, engines: { pi } }), { mode: 0o600 });
    vi.stubEnv('YURI_PRIVATE_CREDENTIALS_FILE', file);
  }

  it('fails before launch without private credentials or with a different selector', async () => {
    vi.stubEnv('YURI_PRIVATE_CREDENTIALS_FILE', undefined);
    await expect(rpc('pi', '', { extensions })).rejects.toThrow('credentials unavailable');
    privateFile();
    for (const model of ['local', 'other/local', 'yuri/other', '']) {
      await expect(rpc('pi', '', { extensions, model })).rejects.toThrow('private model unavailable');
    }
  });

  it('loads the temporary Pi extension, confirms active tools and sends calls only to the Host', async () => {
    privateFile();
    const calls: unknown[] = [];
    const result = await cli('pi', `
      assert(args.includes('--no-session') && args.includes('--no-extensions') && !args.includes('--session-id'));
      const path = args[args.indexOf('--extension') + 1];
      assert(path.startsWith(process.env.HOME + '/'));
      const handlers = {};
      let tool, answer;
      const ctx = {ui:{
        setStatus(statusKey,statusText){send({type:'extension_ui_request',method:'setStatus',statusKey,statusText})},
        input(title,placeholder){return new Promise(resolve=>{answer=resolve;send({type:'extension_ui_request',method:'input',title,placeholder,id:'ui'})})}
      }};
      const init = import(path).then(({default:load})=>{
        load({on:(key,fn)=>handlers[key]=fn,registerTool:t=>tool=t,getActiveTools:()=>[tool.name]});
        handlers.session_start({},ctx);
      });
      require('node:readline').createInterface({input:process.stdin}).on('line', async line=>{
        const f = JSON.parse(line);
        await init;
        if(f.type==='get_state') return send({type:'response',id:f.id,command:f.type,success:true,data:{messageCount:0,sessionId:'private',model:{provider:'yuri',id:'local'}}});
        if(f.type==='extension_ui_response') return answer(f.value);
        assert.equal(f.message,'visible');
        assert.equal(handlers.before_agent_start({systemPrompt:'base'}).systemPrompt,'base\\n\\nprivate system');
        assert.equal((await handlers.tool_call({toolName:'bash'},ctx)).block,true);
        assert.equal(await handlers.tool_call({toolName:'probe'},ctx),undefined);
        const result=await tool.execute('id',{value:1},undefined,undefined,ctx);
        assert.equal(result.content[0].text,'ok');
        send({type:'agent_end'});
      });`, () => runPi({ directory, prompt: 'visible', resume: session, signal: extensions.signal, images: [],
      extensions: { ...extensions, call: async (...args) => { calls.push(args.slice(0, 3)); return 'ok'; } },
      onText() {}, onTool() {}, approve: async () => false }));
    expect(calls).toEqual([['id', 'probe', { value: 1 }]]);
    expect(result).toEqual({});
  });

  it('rejects a native-only Pi handshake for a private turn', async () => {
    privateFile();
    await expect(rpc('pi', 'process.exit(1)', { extensions }, 'state.messageCount=0')).rejects.toThrow('initialization failed');
  });

  it('rejects unverified instruction channels, tool collisions and OMP private turns', async () => {
    await expect(rpc('pi', '', { extensions: { ...extensions, developer: 'required' } })).rejects.toThrow('developer');
    await expect(rpc('omp', '', { extensions })).rejects.toThrow('unavailable');
    await expect(rpc('pi', '', { extensions: { ...extensions, tools: [{ ...extensions.tools[0]!, name: 'bash' }] } })).rejects.toThrow('Duplicate');
  });

  it('reads fixed width pi columns and preserves nested model IDs', async () => {
    expect(await cli('pi', `assert.deepEqual(args,['--list-models']);
      console.log('provider  model            context  max-out  thinking  images');
      console.log('provider  org/model:exact  64K      2.0K     no        yes');`,
    () => listPiModels('pi', directory))).toEqual([{ id: model, name: model }]);
  });

  it('uses omp chat selectors and filters non-chat models', async () => {
    expect(await cli('omp', `assert.deepEqual(args,['models','--json']);
      send({models:[{kind:'chat',selector:'${model}',id:'org/model:exact',name:'Native'},{kind:'image',id:'other'}]});`,
    () => listPiModels('omp', directory))).toEqual([{ id: model, name: 'Native' }]);
  });

  for (const engine of ['pi', 'omp'] as const) {
    it(`${engine} distinguishes discovery failure from an empty list`, async () => {
      await expect(cli(engine, `console.log('unavailable')`, () => listPiModels(engine, directory))).rejects.toThrow('catalog');
    });

    it(`${engine} resumes, forwards images, streams once and grants only this tool call`, async () => {
      const events: unknown[] = [];
      const result = await rpc(engine, `
        if (frame.type === 'prompt') {
          assert.equal(args[args.indexOf('--model')+1],'${model}');
          assert.equal(args[args.indexOf('--session-id')+1],'${session}');
          assert.deepEqual(frame.images,[{type:'image',mimeType:'image/png',data:'YQ=='}]);
          assert.equal(frame.message,'/delegate test');
          send({type:'response',id:frame.id,command:'prompt',success:true});
          send({type:'tool_execution_start',toolName:'read',toolCallId:'t',args:{}});
          send({type:'extension_ui_request',method:'${engine === 'pi' ? 'confirm' : 'select'}',id:'p',title:'read',approval:true,options:['Always Approve','Approve Once','Deny']});
        } else {
          assert.deepEqual(frame,{type:'extension_ui_response',id:'p',${engine === 'pi' ? 'confirmed:true' : "value:'Approve Once'"}});
          send({type:'tool_execution_end',toolCallId:'t',toolName:'read',result:{content:[{type:'image',mimeType:'image/png',data:'Yg=='}]}});
          send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'hi'}});
          send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'hi!'}]}});
          send({type:'agent_end'});
        }`, { model, resume: session, prompt: '/delegate test', images: [{ mime: 'image/png', data: 'YQ==' }],
        onText: text => events.push(text), onTool: (...args) => events.push(args), onImage: (...args) => events.push(args),
        approve: async (...args) => { events.push(args); return true; } });
      expect(result.resume).toBe(session);
      expect(events).toEqual([['t', 'read', 'running', '{}'], ['p', 'read'], ['image/png', 'Yg=='], ['t', 'read', 'completed', ''], 'hi', '!']);
    });

    it(`${engine} leaves the CLI default intact and denies on approval failure`, async () => {
      await rpc(engine, `assert(!args.includes('--model'));
        if (frame.type === 'prompt') send({type:'extension_ui_request',method:'confirm',id:'p',title:'write'});
        else {assert.equal(frame.confirmed,false);send({type:'agent_end'});}`,
      { model: '__default__', approve: async () => { throw new Error('disconnected'); } });
    });

    it(`${engine} rejects fuzzy substitutions before prompting`, async () => {
      await expect(rpc(engine, 'process.exit(1)', { model: 'provider/other' })).rejects.toThrow('model mismatch');
    });

    it(`${engine} permits transcript replay only for missing sessions before submission`, async () => {
      await expect(rpc(engine, 'process.exit(1)', { resume: session }, 'state.messageCount=0')).rejects.toBeInstanceOf(ResumeUnavailable);
    });

    it(`${engine} fails on model errors even if the process stays alive`, async () => {
      await expect(rpc(engine, `send({type:'message_end',message:{role:'assistant',stopReason:'error'}});
        send({type:'agent_end'});`)).rejects.toThrow('turn failed');
    });
  }

  it('pi refuses a missing permission extension', async () => {
    await expect(rpc('pi', 'process.exit(1)', {}, 'state.noGate=true')).rejects.toThrow('initialization failed');
  });

  it('aborts an active process even with no final event', async () => {
    const controller = new AbortController();
    await expect(rpc('omp', `send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'a'}})`, {
      signal: controller.signal, onText: () => controller.abort(new Error('cancelled')),
    })).rejects.toThrow('cancelled');
  });
});
