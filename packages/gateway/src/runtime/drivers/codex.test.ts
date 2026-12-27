import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ResumeUnavailable, type AgentTurn } from '../agent-turn.ts';
import { runCodex } from './codex.ts';

// Exercise the real stdio boundary without using a developer's login in CI.
describe.skipIf(process.platform === 'win32')('Codex app-server', () => {
  let directory: string;
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function run(script: string, overrides: Partial<AgentTurn> = {}) {
    directory = mkdtempSync(join(tmpdir(), 'codex-driver-'));
    writeFileSync(join(directory, 'codex'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const send = frame => console.log(JSON.stringify(frame));
const scope = {threadId:'thread', turnId:'turn'};
const event = (method, data, id) => send({method, id, params:{...scope, ...data}});
const complete = () => event('turn/completed', {turn:{id:'turn',status:'completed'}});
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(overrides.extensions
      ? ['app-server', '-c', 'cli_auth_credentials_store="file"', '-c', 'mcp_oauth_credentials_store="file"'] : ['app-server'])});
let initialized = false;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params,result,error} = JSON.parse(line);
  if (method === 'initialize') {
    assert.equal(params.capabilities?.experimentalApi,${overrides.extensions ? 'true' : 'undefined'});
    return send({id,result:{}});
  }
  if (method === 'initialized') { initialized = true; return; }
  if (method === 'thread/start' || method === 'thread/resume') {
    assert.ok(initialized);
    if (params.threadId === 'missing') return send({id,error:{code:-32600,message:'no rollout found for thread id missing'}});
    if (params.threadId === 'unsupported') return send({id,error:{code:-32601,message:'Method not found'}});
    if (params.threadId === 'locked') return send({id,error:{code:-32600,message:'storage locked'}});
    assert.equal(params.approvalPolicy,'untrusted');
    assert.equal(params.sandbox,'read-only');
    assert.equal(params.approvalsReviewer,'user');
    if (params.model) {
      assert.equal(params.model,'test-model');
      assert.equal(method,'thread/resume');
      assert.equal(params.threadId,'thread');
    }
    const sandbox = {type:'readOnly',networkAccess:params.threadId === 'unsafe'};
    if (${!!overrides.extensions}) {
      assert.equal(method,'thread/start');
      assert.equal(params.ephemeral,true);
      assert.equal(params.developerInstructions,'private developer');
      assert.equal(params.baseInstructions,undefined);
      assert.deepEqual(params.dynamicTools,[{type:'function',name:'probe',description:'test',inputSchema:{type:'object'}}]);
    } else assert.equal(params.dynamicTools,undefined);
    return send({id,result:{...params,thread:{id:params.threadId || 'thread',ephemeral:${overrides.prompt === 'persistent' ? 'false' : 'params.ephemeral'}},sandbox}});
  }
  if (method === 'turn/start') {
    assert.equal(params.threadId,'thread');
    send({id,result:{turn:{id:'turn'}}});
  }
  ${script}
});`, { mode: 0o700 });
    const path = process.env.PATH;
    try {
      process.env.PATH = directory + delimiter + path;
      return runCodex({ directory, prompt: 'hello', images: [], signal: new AbortController().signal,
        onText() {}, onTool() {}, approve: async () => false, ...overrides });
    } finally {
      process.env.PATH = path;
    }
  }

  const extensions = {
    tools: [{ name: 'probe', description: 'test', inputSchema: { type: 'object' } }],
    developer: 'private developer', system: '', context: '', signal: new AbortController().signal,
    call: async () => { throw new Error('private error'); },
  };

  it('only dispatches registered functions on this ephemeral turn and sanitizes errors', async () => {
    const calls: unknown[] = [];
    const result = await run(`
      if (method === 'turn/start') {
        const call = {callId:'a',namespace:null,tool:'probe',arguments:{key:'value'}};
        [call,{...call,callId:'b'},{...call,turnId:'other'},{...call,tool:'other'},{...call,namespace:'other'}]
          .forEach((p,i)=>event('item/tool/call',p,i));
      } else {
        assert.equal(result.success,id===0);
        assert.equal(result.contentItems[0].text,id===0?JSON.stringify({ok:true}):'Tool call failed');
        if ((global.count=(global.count||0)+1)===5) complete();
      }`, { resume: 'missing', extensions: { ...extensions, call: async (...args) => {
      calls.push(args);
      if (args[0] === 'b') throw new Error('private error');
      return { ok: true };
    } } });
    expect(result).toEqual({});
    expect(calls).toEqual([['a', 'probe', { key: 'value' }], ['b', 'probe', { key: 'value' }]]);
  });

  it('stops pending dynamic calls when the grant is revoked', async () => {
    const grant = new AbortController();
    await expect(run(`event('item/tool/call',{callId:'a',tool:'probe',arguments:{}},5);`, {
      extensions: { ...extensions, signal: grant.signal, call: async () => { grant.abort(); return new Promise(() => {}); } },
    })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('cannot replace base instructions with an append-only system contribution', async () => {
    await expect(run('complete();', { extensions: { ...extensions, system: 'private' } })).rejects.toThrow('system instructions');
  });

  it('refuses a persistent private thread before sending the prompt', async () => {
    await expect(run('complete();', { extensions, prompt: 'persistent' })).rejects.toThrow('ephemeral thread');
  });

  it('resumes with an image, scopes deltas and does not repeat completed text', async () => {
    const text: string[] = [];
    const result = await run(`
      assert.equal(params.input[0].text,'hello');
      assert.deepEqual(params.input[1],{type:'image',url:'data:image/png;base64,YQ=='});
      event('item/agentMessage/delta',{turnId:'old',itemId:'a',delta:'ignore'});
      event('item/agentMessage/delta',{itemId:'a',delta:'你好'});
      event('item/completed',{item:{type:'agentMessage',id:'a',text:'你好'}});
      event('item/completed',{item:{type:'agentMessage',id:'b',text:'!'}});
      complete();`, { model: 'test-model', resume: 'thread', images: [{ mime: 'image/png', data: 'YQ==' }],
      onText: delta => text.push(delta) });
    expect(result.resume).toBe('thread');
    expect(text).toEqual(['你好', '!']);
  });

  it('correlates approvals, grants only the requested scope and fails closed', async () => {
    const states: string[] = [];
    const requests: string[] = [];
    await run(`
      const permissions = {network:{enabled:true}};
      const item = {type:'fileChange',id:'f',changes:[{path:'sample.txt'}]};
      if (method === 'turn/start') {
        event('item/started',{item});
        event('item/fileChange/requestApproval',{itemId:'f'},1);
        event('item/commandExecution/requestApproval',{itemId:'c',command:'pwd'},2);
        event('item/permissions/requestApproval',{itemId:'p',permissions},3);
        event('item/permissions/requestApproval',{itemId:'x',turnId:'other',permissions},4);
        event('unknown',{},5);
      } else {
        if (id === 1) assert.deepEqual(result,{decision:'decline'});
        if (id === 2) assert.deepEqual(result,{decision:'accept'});
        if (id === 3) assert.deepEqual(result,{permissions,scope:'turn'});
        if (id === 4) assert.deepEqual(result,{permissions:{},scope:'turn'});
        if (id === 5) assert.equal(error.code,-32601);
        if ((global.count = (global.count || 0) + 1) === 5) {
          event('item/completed',{item:{...item,status:'declined'}});
          complete();
        }
      }`, {
      approve: async (id, detail) => {
        requests.push(id);
        if (detail.includes('sample.txt')) throw new Error('disconnected');
        return detail.includes('pwd') || detail.includes('network');
      },
      onTool: (id, name, state, detail) => states.push([id, name, state, detail].join(' ')),
    });
    expect(new Set(requests).size).toBe(3);
    expect(states).toEqual(['f fileChange running sample.txt', 'f fileChange error sample.txt']);
  });

  it('interrupts the active turn even when approval is pending', async () => {
    const controller = new AbortController();
    await expect(run(`
      if (method === 'turn/start') event('item/commandExecution/requestApproval',{command:'pwd'},0);
      else {
        assert.equal(method,'turn/interrupt');
        assert.deepEqual(params,scope);
        require('node:fs').writeFileSync('interrupt','ok');
        event('turn/completed',{turn:{id:'turn',status:'interrupted'}});
      }`, { signal: controller.signal, approve: () => {
      controller.abort();
      return new Promise<boolean>(() => {});
    } })).rejects.toMatchObject({ name: 'AbortError' });
    expect(readFileSync(join(directory, 'interrupt'), 'utf8')).toBe('ok');
  });

  for (const resume of ['missing', 'unsupported']) {
    it(`signals ${resume} thread/resume without starting a turn`, async () => {
      await expect(run('complete();', { resume })).rejects.toBeInstanceOf(ResumeUnavailable);
    });
  }

  it('does not replay on storage errors or stale resume errors after turn/start', async () => {
    await expect(run('complete();', { resume: 'locked' })).rejects.toThrow('storage locked');
    await expect(run(`send({id:2,error:{code:-32600,message:'no rollout found for thread id thread'}});`,
      { resume: 'thread' })).rejects.toThrow('no rollout found');
  });

  it('refuses a resumed thread with broader sandbox permissions before sending input', async () => {
    await expect(run('complete();', { resume: 'unsafe' })).rejects.toThrow('Unsafe Codex approval policy');
  });

  it('propagates failed turns', async () => {
    await expect(run(`event('turn/completed',{turn:{id:'turn',status:'failed',error:{message:'model unavailable'}}});`))
      .rejects.toThrow('model unavailable');
  });

  it('does not return a resume handle after an early exit', async () => {
    await expect(run('process.exit(1);')).rejects.toThrow('exited before turn completion');
  });
});
