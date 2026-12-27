import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ResumeUnavailable, type AgentTurn } from '../agent-turn.ts';
import { runClaudeCode } from './claude-code.ts';

const session = 'fc28e0cf-4a70-4892-a245-ae9a27f7bf11';

// Opt in only with process-local provider credentials. Keep CLI state out of the user's profile.
if (process.env.YURI_TEST_CLAUDE_MODEL) {
  it('runs a real Claude Code session with approval, denial, cancellation and image input', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'claude-live-'));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(directory, '.config');
    const controller = new AbortController();
    let resume: string | undefined;
    async function live(prompt: string, approve: AgentTurn['approve'], images: AgentTurn['images'] = []) {
      const chunks: string[] = [];
      const states: string[] = [];
      const result = await runClaudeCode({ directory, prompt, images, resume, signal: controller.signal,
        model: process.env.YURI_TEST_CLAUDE_MODEL, approve, onText: delta => chunks.push(delta),
        onTool: (_, name, state) => states.push(`${name}:${state}`),
      });
      expect(Boolean(result.resume)).toBe(true);
      if (resume) expect(result.resume === resume).toBe(true);
      resume = result.resume;
      return { text: chunks.join('').trim(), states };
    }
    try {
      const deny = async () => false;
      const pin = `violet${Math.floor(Math.random() * 100000)}`;
      await live(`Reply only ${pin}. Do not use tools or save memory.`, deny);
      expect((await live('Repeat your last answer exactly. No tools.', deny)).text === pin).toBe(true);
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const image = await live('If an image is attached reply only IMAGE, otherwise reply NONE. No tools.', deny, [{ mime: 'image/png', data: png }]);
      expect(image.text === 'IMAGE').toBe(true);
      for (const action of ['allow', 'deny', 'cancel']) {
        let asked = false;
        const command = `touch ${action}.txt`;
        const runTool = live(`Use Bash exactly once to run ${command} in current directory. On denial stop.`, async (_, description) => {
          if (!description.startsWith('Bash ') || JSON.parse(description.slice(5)).command !== command) return false;
          asked = true;
          if (action === 'cancel') controller.abort();
          return action === 'allow';
        });
        if (action === 'cancel') await expect(runTool).rejects.toMatchObject({ name: 'AbortError' });
        else expect((await runTool).states).toContain(action === 'allow' ? 'Bash:completed' : 'Bash:error');
        expect(asked).toBe(true);
        expect(existsSync(join(directory, `${action}.txt`))).toBe(action === 'allow');
      }
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 180_000);
}

async function run(script: string, overrides: Partial<AgentTurn> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'claude-turn-'));
  const previous = process.env.PATH;
  try {
    writeFileSync(join(directory, 'claude'), `#!/usr/bin/env node
      const send = frame => console.log(JSON.stringify(frame));
      const success = () => send({type:'result', subtype:'success', session_id:'${session}', result:'hello'});
      const ask = () => send({type:'control_request', request_id:'r', request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'pwd'}}});
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const frame = JSON.parse(line);
        ${script}
      });
    `, { mode: 0o700 });
    process.env.PATH = directory + delimiter + previous;
    const text: string[] = [];
    const tools: Parameters<AgentTurn['onTool']>[] = [];
    const result = await runClaudeCode({
      directory, prompt: 'test', images: [], signal: new AbortController().signal,
      onText: delta => text.push(delta), onTool: (...args) => tools.push(args),
      approve: async () => false, ...overrides,
    });
    return { result, text, tools };
  } finally {
    process.env.PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('Claude Code stdio', () => {
  const extensions = {
    tools: [{ name: 'probe', description: 'test', inputSchema: { type: 'object' } }],
    developer: '', system: 'private system', context: '', signal: new AbortController().signal,
    call: async () => 'ok',
  };

  for (const connected of [true, false]) {
    it(`requires MCP registration before submitting the private prompt (connected=${connected})`, async () => {
      const pending = run(`
        const assert = require('node:assert/strict');
        const args = process.argv;
        for (const arg of ['--bare','--strict-mcp-config','--no-session-persistence']) assert(args.includes(arg));
        assert(!args.some(arg=>arg.includes('--resume')||arg.includes('private system')||arg.includes('YURI_MCP')));
        assert.equal(require('node:fs').readFileSync(args[args.indexOf('--append-system-prompt-file')+1],'utf8'),'private system');
        if(frame.type==='user') {
          assert(global.configured);
          assert.equal(frame.message.content[0].text,'test');
          send({type:'system',subtype:'init',session_id:'private'});
          return success();
        }
        const reply=response=>send({type:'control_response',response:{request_id:frame.request_id,subtype:'success',response}});
        if(frame.request.subtype==='initialize') return reply({});
        if(frame.request.subtype==='mcp_set_servers') {
          const config=frame.request.servers.yuri;
          assert.equal(config.type,'stdio');
          assert(config.env.YURI_MCP_KEY && !args.join(' ').includes(config.env.YURI_MCP_KEY));
          global.configured=true;
          return reply({added:['yuri']});
        }
        assert.equal(frame.request.subtype,'mcp_status');
        reply({mcpServers:[{name:'yuri',status:'connected',tools:${connected ? "[{name:'probe'}]" : '[]'}}]});
      `, { extensions, resume: session });
      if (connected) expect((await pending).result).toEqual({});
      else await expect(pending).rejects.toThrow('did not register');
    });
  }

  it('keeps instruction-only turns private and refuses to change developer priority', async () => {
    const result = await run(`
      require('node:assert/strict').equal(frame.type,'user');
      success();`, { extensions: { ...extensions, tools: [] }, resume: session });
    expect(result.result).toEqual({});
    await expect(run('success();', { extensions: { ...extensions, developer: 'private' } })).rejects.toThrow('developer instructions');
  });

  it('only reports a missing conversation before sending the user frame', async () => {
    const missing = `send({type:'result',subtype:'error_during_execution',errors:['No conversation found with session ID: ${session}']});`;
    await expect(run(`
      require('node:assert/strict').equal(frame.request.subtype, 'initialize');
      ${missing}
    `, { resume: session })).rejects.toBeInstanceOf(ResumeUnavailable);
    await expect(run(`
      if (frame.type === 'control_request') return send({type:'control_response',response:{request_id:frame.request_id,subtype:'success'}});
      ${missing}
    `, { resume: session })).rejects.toThrow('Claude Code turn failed');
    await expect(run(`send({type:'result',subtype:'error_during_execution',errors:['Permission denied']});`,
      { resume: session })).rejects.toThrow('initialization failed');
  });

  it('sends images and session options and emits only new visible text', async () => {
    const result = await run(`
      const assert = require('node:assert/strict');
      if (frame.type === 'control_request') return send({type:'control_response',response:{request_id:frame.request_id,subtype:'success'}});
      assert.deepEqual(frame.message, {role:'user',content:[{type:'image',source:{type:'base64',media_type:'image/png',data:'YQ=='}},{type:'text',text:'test'}]});
      for (const arg of ['--resume=${session}','--model=sonnet','--agent=review','--permission-prompt-tool','stdio','default']) assert(process.argv.includes(arg));
      assert(!process.argv.some(arg => /skip-permissions|bypassPermissions/.test(arg)));
      send({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'hel'}}});
      send({type:'assistant',message:{content:[{type:'text',text:'hello'}]}});
      send({type:'assistant',parent_tool_use_id:'sub',message:{content:[{type:'text',text:'nested'}]}});
      success();
    `, { images: [{ mime: 'image/png', data: 'YQ==' }], model: 'sonnet', agent: 'review', resume: session });
    expect(result.text).toEqual(['hel', 'lo']);
    expect(result.result.resume).toBe(session);
  });

  for (const decision of ['allow', 'deny', 'throw']) {
    it(`handles permission ${decision} and links tool results by ID`, async () => {
      const allowed = decision === 'allow';
      const requests: string[] = [];
      const result = await run(`
        if (frame.type === 'user') {
          send({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'t',input:{command:'pwd'}}]}});
          ask();
        } else {
          const assert = require('node:assert/strict');
          assert.equal(frame.type,'control_response');
          assert.equal(frame.response.request_id,'r');
          assert.equal(frame.response.response.behavior,'${allowed ? 'allow' : 'deny'}');
          if (${allowed}) assert.deepEqual(frame.response.response.updatedInput,{command:'pwd'});
          send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'t',is_error:${!allowed},content:[{type:'text',text:'output'}]}]}});
          success();
        }
      `, { approve: async (id, description) => {
        requests.push(`${id} ${description}`);
        if (decision === 'throw') throw new Error('unavailable');
        return allowed;
      } });
      expect(requests).toEqual(['r Bash {"command":"pwd"}']);
      expect(result.tools).toEqual([['t', 'Bash', 'running', '{"command":"pwd"}'], ['t', 'Bash', allowed ? 'completed' : 'error', 'output']]);
      expect(result.text).toEqual(['hello']);
    });
  }

  it('aborts without waiting for a permission answer', async () => {
    const controller = new AbortController();
    await expect(run('ask();', { signal: controller.signal, approve: () => {
      controller.abort();
      return new Promise<boolean>(() => {});
    } })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects malformed, failed and incomplete streams without reflecting CLI data', async () => {
    await expect(run(`console.log('private');`)).rejects.toThrow('Invalid Claude Code JSON');
    await expect(run(`send({type:'result',subtype:'success',is_error:true,result:'private'});`)).rejects.toThrow('Claude Code turn failed');
    await expect(run('process.exit(0);')).rejects.toThrow('without success');
  });
});
