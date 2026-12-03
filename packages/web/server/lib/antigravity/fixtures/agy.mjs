#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const [command, sandbox, profile = 'resume'] = process.argv.slice(2);
assert.equal(command, 'acp');
assert.equal(sandbox, '--sandbox');
assert.ok(process.argv.length <= 5);
assert.equal(process.env.YURI_ACP_FIXTURE_UNRELATED_ENV, undefined);

let sessionId = `fixture-${process.pid}`;
let restored;
let running;
let currentModelId = 'fixture-fast';
const permissions = new Map();
const availableModels = [
  { modelId: 'fixture-fast', name: 'Fixture Fast' },
  { modelId: 'fixture-pro', name: 'Fixture Pro' },
];
const availableCommands = [
  { name: 'compact', description: 'Compact fixture history' },
  { name: 'fixture-help', description: 'Show the active fixture model' },
];

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const reply = (id, result) => send({ id, result });
const update = (sessionUpdate, fields, native = sessionId) => send({
  method: 'session/update', params: { sessionId: native, update: { sessionUpdate, ...fields } },
});
const text = (value, native) => update('agent_message_chunk', { content: { type: 'text', text: value } }, native);
const fail = (id, code) => send({ id, error: { code, message: 'Fixture private diagnostic', data: { ignored: true } } });

function finish(stopReason = 'end_turn') {
  reply(running.id, { stopReason });
  running = undefined;
}

function permission(id, title) {
  permissions.set(id, running.id);
  const toolCall = { toolCallId: `tool-${id}`, title, status: 'pending' };
  update('tool_call', toolCall);
  send({ id, method: 'session/request_permission', params: {
    sessionId, toolCall,
    options: [
      { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject once', kind: 'reject_once' },
    ],
  } });
}

async function prompt(id, params) {
  assert.equal(params.sessionId, sessionId);
  assert.equal(params.prompt[0].type, 'text');
  assert.equal(running, undefined);
  const value = params.prompt[0].text;
  running = { id, value, cancelled: false };
  if (value.startsWith('fixture references ')) {
    text(JSON.stringify(params.prompt.slice(1)));
    finish();
    return;
  }
  assert.equal(params.prompt.length, 1);
  if (value === '/fixture-help' || value === 'fixture model') {
    text(`Active fixture model: ${currentModelId}`);
    finish();
    return;
  }
  if (value === 'fixture hang') {
    text('started');
    return;
  }
  if (value === 'fixture disconnect') {
    text('before disconnect');
    await new Promise((resolve) => process.stdout.write('', resolve));
    process.exit(12);
  }
  if (value === 'fixture error') {
    fail(id, -32603);
    running = undefined;
    return;
  }
  if (value === 'fixture refusal') {
    finish('refusal');
    return;
  }
  if (value === 'fixture output limit') {
    text('𐀀'.repeat(700_000));
    return;
  }
  if (value === 'fixture revoke') {
    permission('p-revoke', 'Revoke this');
    send({ method: '$/cancel_request', params: { requestId: 'p-revoke' } });
    permissions.clear();
    finish();
    return;
  }
  if (value === 'fixture burst') {
    for (let chunk = 0; chunk < 1_000; chunk += 1) text('word ');
    finish();
    return;
  }
  if (value === 'fixture late tool') {
    update('tool_call_update', { toolCallId: 'tool-p-run', title: 'Late tool', status: 'completed' });
    update('session_info_update', { title: 'New Agent title' });
    text('Current turn');
    finish();
    return;
  }
  if (value === 'fixture permissions' || value === 'fixture cancel') {
    text('unknown native session', 'foreign-native-id');
    update('agent_thought_chunk', { content: { type: 'text', text: 'Checking\n' } });
    text('Starting ');
    const frame = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '测试 🌈' } },
    } })}\n`);
    const split = frame.indexOf(Buffer.from('🌈')) + 2;
    process.stdout.write(frame.subarray(0, split));
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.stdout.write(frame.subarray(split));
    permission('p-edit', 'Edit fixture file');
    if (value === 'fixture permissions') permission('p-run', 'Run fixture checks');
    return;
  }
  text(`Antigravity fixture: ${value}${restored ? ` (${restored}, ${sessionId})` : ''}`);
  finish();
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1);
    assert.deepEqual(params.clientCapabilities, {});
    assert.equal(params.clientInfo?.name, 'yuri');
    assert.match(params.clientInfo.version, /^\d+\.\d+\.\d+/);
    const agentCapabilities = profile === 'unsupported' ? {} : { loadSession: true };
    if (profile !== 'unsupported' && profile !== 'load') agentCapabilities.sessionCapabilities = { resume: {}, close: {} };
    reply(id, { protocolVersion: profile === 'wrong-protocol' ? 2 : 1, agentCapabilities });
  } else if (method === 'session/new') {
    assert.equal(params.cwd, process.cwd());
    assert.deepEqual(params.mcpServers, []);
    if (profile === 'logged-out') {
      fail(id, -32000);
      continue;
    }
    if (profile === 'title') update('session_info_update', { title: 'Fixture title' });
    update('available_commands_update', { availableCommands });
    reply(id, { sessionId, ...(profile === 'no-models' ? {} : { models: { availableModels, currentModelId } }) });
  } else if (method === 'session/load' || method === 'session/resume') {
    assert.equal(params.cwd, process.cwd());
    assert.deepEqual(params.mcpServers, []);
    assert.match(params.sessionId, /^fixture-\d+$/);
    if (profile === 'missing') {
      fail(id, -32002);
      continue;
    }
    assert.equal(method, profile === 'load' ? 'session/load' : 'session/resume');
    sessionId = params.sessionId;
    restored = method;
    if (method === 'session/load') text('historical replay');
    update('available_commands_update', { availableCommands });
    if (profile === 'changed-models') currentModelId = 'fixture-pro';
    const restoredModels = profile === 'changed-models' ? availableModels.slice(1) : availableModels;
    reply(id, profile === 'no-models' || profile === 'resume-without-models' ? {} : {
      models: { availableModels: restoredModels, currentModelId },
    });
  } else if (method === 'session/set_model') {
    assert.equal(params.sessionId, sessionId);
    assert.equal(running, undefined);
    if (profile === 'pending-model') continue;
    if (profile === 'reject-model' || !availableModels.some(({ modelId }) => modelId === params.modelId)) {
      fail(id, -32602);
      continue;
    }
    currentModelId = params.modelId;
    reply(id, {});
  } else if (method === 'session/close') {
    assert.equal(params.sessionId, sessionId);
    reply(id, {});
  } else if (method === 'session/prompt') {
    await prompt(id, params);
  } else if (method === 'session/cancel') {
    assert.equal(id, undefined);
    assert.equal(params.sessionId, sessionId);
    if (running?.value === 'fixture hang') continue;
    if (running) running.cancelled = true;
    if (running && permissions.size === 0) finish('cancelled');
  } else if (permissions.has(id)) {
    assert.equal(permissions.get(id), running.id);
    permissions.delete(id);
    if (running.cancelled) {
      assert.deepEqual(result, { outcome: { outcome: 'cancelled' } });
      if (permissions.size === 0) {
        text('stopped');
        finish('cancelled');
      }
    } else {
      const option = result.outcome.optionId;
      assert.equal(result.outcome.outcome, 'selected');
      assert.ok(option === 'yes' || option === 'no');
      update('tool_call_update', {
        toolCallId: `tool-${id}`, status: option === 'yes' ? 'completed' : 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: option } },
          { type: 'diff', path: '/workspace/file.js', oldText: 'a\n', newText: 'b\n' },
          { type: 'terminal', terminalId: 'unsupported-fixture-terminal' },
        ],
        rawOutput: 'Fixture private tool data',
      });
      if (!permissions.size) send({ id: 'fs-denial', method: 'fs/read_text_file', params: { sessionId, path: '/workspace/file.js' } });
    }
  } else if (id === 'fs-denial') {
    assert.equal(error?.code, -32601);
    update('session_info_update', { title: 'Agent title' });
    text('done');
    finish();
  } else {
    assert.fail('Unexpected fixture protocol message');
  }
}
