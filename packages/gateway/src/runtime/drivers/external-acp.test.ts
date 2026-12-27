import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ResumeUnavailable, type AgentTurn } from '../agent-turn.ts';
import { listExternalAcpModels, runExternalAcp } from './external-acp.ts';

const script = `
const { appendFileSync } = require('node:fs');
const scenario = process.env.ACP_SCENARIO;
const send = frame => console.log(JSON.stringify(frame));
const update = (update, sessionId = 's') => send({method:'session/update', params:{sessionId, update}});
const chunk = text => ({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
const configOptions = currentValue => [{id:'model',type:'boolean'}, {id:'backend',category:'model',type:'select',currentValue,
  options:[{options:[{value:'a',name:'Alpha'},{value:'b'}]}, {value:'a'},null]}];
const models = {currentModelId:'a',availableModels:[{modelId:'b',name:'Beta'}]};
let prompt;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  appendFileSync('frames', line+'\\n');
  const {method,id,params,result} = JSON.parse(line);
  const ok = result => send({id,result});
  if (method === 'initialize') return ok({agentCapabilities:{promptCapabilities:{image:scenario!=='blind'},
    loadSession:!scenario.endsWith('no-load'),sessionCapabilities:scenario==='resume'?{resume:{}}:{}}});
  if (method === 'session/resume') return send({id,error:{code:-32601,message:'unsupported'}});
  if (method === 'session/load') {
    if (scenario === 'auth') return send({id,error:{code:-32000,message:'Authentication required'}});
    update(chunk('old'));
    if (scenario.startsWith('legacy-')) return ok({models:{currentModelId:scenario==='legacy-ok'?'b':'a'}});
    return ok({configOptions:configOptions('a')});
  }
  if (method === 'session/new') return ok({sessionId:'s', ...(scenario==='none'?{}:scenario.startsWith('legacy')?{models}:{models,configOptions:configOptions('a')})});
  if (method === 'session/set_config_option') return ok({configOptions:configOptions(scenario==='wrong'?'a':params.value)});
  if (method === 'session/set_model') {
    if (scenario === 'legacy-error-no-load') return send({id,error:{code:-32602,message:'Model rejected'}});
    if (scenario === 'legacy-wrong-no-load') return ok({models:{currentModelId:'a'}});
    return ok(scenario==='legacy'?{models:{currentModelId:params.modelId}}:{});
  }
  if (method === 'session/prompt') {
    prompt = id;
    update(chunk('foreign'),'other');
    update(chunk('answer'));
    update({sessionUpdate:'agent_message_chunk',content:{type:'image',mimeType:'image/png',data:'AA=='}});
    update({sessionUpdate:'tool_call',title:'Read',toolCallId:'t'});
    send({id:99,method:'session/request_permission',params:{sessionId:'s',toolCall:{title:'Read'},
      options:[{optionId:'always',kind:'allow_always'},{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]}});
  }
  if (id === 99 && result) {
    update({sessionUpdate:'tool_call_update',toolCallId:'t',status:'completed',rawOutput:'done'});
    send({id:prompt,result:{stopReason:'end_turn'}});
  }
});`;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(scenario = 'config') {
  const directory = mkdtempSync(join(tmpdir(), 'external-acp-'));
  directories.push(directory);
  const command = { command: process.execPath, args: ['-e', script], env: { ACP_SCENARIO: scenario } };
  const controller = new AbortController();
  const turn: AgentTurn = { directory, signal: controller.signal, prompt: 'hello', images: [], model: 'b',
    onText: vi.fn(), onImage: vi.fn(), onTool: vi.fn(), approve: vi.fn(async () => false) };
  const frames = () => readFileSync(join(directory, 'frames'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { controller, turn, frames, list: () => listExternalAcpModels(command, directory), run: () => runExternalAcp(command, turn) };
}

const privateAgent = `
const {createInterface} = require('node:readline');
const {spawn} = require('node:child_process');
const {appendFileSync} = require('node:fs');
const assert = require('node:assert/strict');
const send = frame => console.log(JSON.stringify(frame));
let mcp, prompt, server;
createInterface({input:process.stdin}).on('line', line => {
  const {method,id,params} = JSON.parse(line);
  const ok = result => send({id,result});
  assert(!process.env.ACP_SCENARIO);
  appendFileSync('frames',JSON.stringify({method,home:process.env.HOME})+'\\n');
  if(method==='initialize') return ok({agentCapabilities:{loadSession:true}});
  if(method==='session/new') {
    assert(!params.sessionId);
    server=params.mcpServers[0];
    assert.equal(server.name,'yuri');
    if(process.argv.includes('ignore')) return ok({sessionId:'s'});
    const env=Object.fromEntries(server.env.map(({name,value})=>[name,value]));
    const child=spawn(server.command,server.args,{env:{...process.env,...env}});
    mcp=(id,method,params)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\\n');
    createInterface({input:child.stdout}).on('line',line=>{
      const {id,result}=JSON.parse(line);
      if(id===1){mcp(undefined,'notifications/initialized',{});mcp(2,'tools/list',{});}
      if(id===2) assert.deepEqual(result.tools.map(t=>t.name),['probe']);
      if(id===3) {
        assert.equal(result.content[0].text,'ok');
        send({id:prompt,result:{stopReason:'end_turn'}});
      }
    });
    ok({sessionId:'s',models:{currentModelId:'a',availableModels:[{modelId:'b'}]}});
    return;
  }
  if(method==='session/set_model') return ok({});
  if(method==='session/load') {
    assert.deepEqual(params.mcpServers,[server]);
    ok({models:{currentModelId:'b'}});
    setTimeout(()=>mcp(1,'initialize',{protocolVersion:'2025-06-18'}),40);
    return;
  }
  assert.equal(method,'session/prompt');
  prompt=id;
  mcp(3,'tools/call',{name:'probe',arguments:{value:1}});
});`;

function privateFixture(ignore = false) {
  const f = fixture();
  const call = vi.fn(async () => 'ok');
  f.turn.extensions = { tools: [{ name: 'probe', description: 'probe', inputSchema: { type: 'object' } }],
    signal: f.turn.signal, system: '', developer: '', context: '', call };
  f.turn.resume = 'native';
  if (ignore) f.turn.model = undefined;
  return { ...f, call, run: () => runExternalAcp({ command: process.execPath, args: ['-e', privateAgent, ignore ? 'ignore' : 'accept'],
    env: { ACP_SCENARIO: 'native' } }, f.turn) };
}

it('rebuilds the private MCP session on replay and preserves registration on model verification load', async () => {
  const f = privateFixture();
  for (let i = 0; i < 2; i++) expect(await f.run()).toEqual({});
  expect(f.call).toHaveBeenCalledTimes(2);
  const frames = f.frames();
  const methods = ['initialize', 'session/new', 'session/set_model', 'session/load', 'session/prompt'];
  expect(frames.map(frame => frame.method)).toEqual([...methods, ...methods]);
  expect(frames[0].home).not.toBe(frames[5].home);
  for (const frame of frames) expect(existsSync(frame.home)).toBe(false);
});

it('cancels while waiting for ignored MCP registration without sending the prompt', async () => {
  const f = privateFixture(true);
  const running = f.run();
  await vi.waitFor(() => expect(f.frames()).toHaveLength(2));
  f.controller.abort();
  await expect(running).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.frames().map(frame => frame.method)).toEqual(['initialize', 'session/new']);
  expect(f.call).not.toHaveBeenCalled();
});

it('discovers grouped choices in the requested directory without submitting a prompt', async () => {
  const f = fixture();
  expect(await f.list()).toEqual([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'b' }]);
  expect(f.frames().map(frame => frame.method)).toEqual(['initialize', 'session/new']);
  expect(f.frames()[1].params.cwd).toBe(f.turn.directory);
});

it('restores without replay, confirms the selector and streams only live content', async () => {
  const f = fixture('resume');
  f.turn.resume = 's';
  f.turn.images = [{ mime: 'image/png', data: 'AA==' }];
  f.turn.approve = async () => true;
  expect(await f.run()).toEqual({ resume: 's' });
  const frames = f.frames();
  expect(frames.slice(0, 5).map(frame => frame.method)).toEqual(['initialize', 'session/resume', 'session/load', 'session/set_config_option', 'session/prompt']);
  expect(frames[3].params).toEqual({ sessionId: 's', configId: 'backend', value: 'b' });
  expect(frames[4].params.prompt).toEqual([{ type: 'text', text: 'hello' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }]);
  expect(frames[5].result.outcome).toEqual({ outcome: 'selected', optionId: 'yes' });
  expect(f.turn.onText).toHaveBeenCalledExactlyOnceWith('answer');
  expect(f.turn.onImage).toHaveBeenCalledWith('image/png', 'AA==');
  expect(f.turn.onTool).toHaveBeenCalledWith('t', 'Read', 'completed', 'done');
});

it('uses advertised legacy models and denies failed reviews', async () => {
  expect(await fixture('legacy').list()).toEqual([{ id: 'b', name: 'Beta' }]);
  const f = fixture('legacy');
  f.turn.approve = async () => { throw new Error('failed'); };
  await f.run();
  expect(f.frames()[2]).toMatchObject({ method: 'session/set_model', params: { modelId: 'b' } });
  expect(f.frames().at(-1).result.outcome.optionId).toBe('no');
});

it('accepts a successful empty set_model acknowledgement when load is unsupported', async () => {
  const f = fixture('legacy-no-load');
  expect(await f.run()).toEqual({ resume: 's' });
  expect(f.frames().filter(frame => frame.method).map(frame => frame.method)).toEqual([
    'initialize', 'session/new', 'session/set_model', 'session/prompt',
  ]);
});

it('rejects explicit mismatches and RPC errors even when load is unsupported', async () => {
  for (const scenario of ['legacy-wrong-no-load', 'legacy-error-no-load']) {
    const f = fixture(scenario);
    await expect(f.run()).rejects.toThrow(scenario === 'legacy-error-no-load' ? 'Model rejected' : 'did not confirm');
    expect(f.frames().map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/set_model']);
  }
});

it('reads back an empty legacy acknowledgement before prompting', async () => {
  const f = fixture('legacy-ok');
  await f.run();
  expect(f.frames().slice(2, 5).map(frame => frame.method)).toEqual(['session/set_model', 'session/load', 'session/prompt']);
  expect(f.turn.onText).toHaveBeenCalledExactlyOnceWith('answer');
});

it('does not mask missing capabilities or a mismatched model', async () => {
  await expect(fixture('none').list()).rejects.toThrow('advertise');
  for (const scenario of ['blind', 'none', 'wrong', 'legacy-wrong']) {
    const f = fixture(scenario);
    if (scenario === 'blind') f.turn.images = [{ mime: 'image/png', data: 'AA==' }];
    await expect(f.run()).rejects.toThrow(/image|model/);
    expect(f.frames().some(frame => frame.method === 'session/prompt')).toBe(false);
  }
});

it('only signals safe replay when restore is unavailable', async () => {
  const unsupported = fixture('no-load');
  unsupported.turn.resume = 's';
  await expect(unsupported.run()).rejects.toBeInstanceOf(ResumeUnavailable);
  const auth = fixture('auth');
  auth.turn.resume = 's';
  await expect(auth.run()).rejects.toThrow('Authentication required');
});

it.skipIf(process.platform === 'win32')('interrupts the session and cancels unresolved approvals', async () => {
  const f = fixture();
  f.turn.approve = async () => { f.controller.abort(); return true; };
  await expect(f.run()).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.frames().slice(-2)).toMatchObject([{ method: 'session/cancel' }, { id: 99, result: { outcome: { outcome: 'cancelled' } } }]);
});
