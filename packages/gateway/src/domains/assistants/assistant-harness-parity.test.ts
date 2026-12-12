import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Fiber, Stream } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalEvent } from '../../core/types.ts';
import { startGatewayServer, type GatewayServerController } from '../../server.ts';
import type { CleanLlmCompletionInput, CleanLlmCompletionResponse } from './harness-types.ts';
import type { YuriToolContext } from '../../plugins/plugin-host.ts';

const tempDirs: string[] = [];
const controllers: GatewayServerController[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (controllers.length > 0) {
    const ctrl = controllers.pop()!;
    await ctrl.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function bootHarnessGateway(
  handler: (input: CleanLlmCompletionInput, callIndex: number) => Promise<CleanLlmCompletionResponse> | CleanLlmCompletionResponse,
  extra: Record<string, unknown> = {},
) {
  const dataDir = makeTempDir('yuri-asst-parity-data-');
  const workspaceDir = makeTempDir('yuri-asst-parity-ws-');
  let callIndex = 0;
  const calls: CleanLlmCompletionInput[] = [];

  const gw = await startGatewayServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    opencodeWorkspaceDir: workspaceDir,
    runtime: 'desktop',
    opencodeMode: 'builtin',
    uiPassword: null,
    messageQueueDispatchIntervalMs: 0,
    llmDelegate: {
      catalog: async () => ({
        connected: ['openai'],
        providers: [{ id: 'openai', name: 'OpenAI' }],
        models: [{ providerID: 'openai', modelID: 'gpt-5', id: 'gpt-5', acceptsImages: true }],
      }),
      complete: async (body) => ({
        id: 'cmpl_http',
        object: 'chat.completion',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `ok:${(body.messages as any)?.length ?? 0}` } }],
      }),
      createChatCompletion: async (input) => {
        calls.push(input);
        callIndex += 1;
        return handler(input, callIndex);
      },
      stop: async () => {},
    },
    ...extra,
  });
  controllers.push(gw);

  const port = gw.getPort()!;
  const base = `http://127.0.0.1:${port}`;
  const token = await gw.ensureDesktopLocalClientToken();
  const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const req = async (method: string, routePath: string, body?: unknown) => {
    const res = await fetch(`${base}${routePath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  return { gw, dataDir, workspaceDir, base, token, calls, req };
}

describe('Assistant Harness vNext Full Parity (TDD Integration)', () => {
  it('lists and changes only the current assistant’s result subscriptions without editing tasks', async () => {
    const seen: string[] = [];
    const actions = [
      ['load_tools', { domain: 'yuri.tasks' }], ['list_scheduled_tasks', {}],
      ['update_scheduled_task', { projectID: '', taskID: 'shared', reportToMe: true }],
      ['list_scheduled_tasks', {}],
      ['update_scheduled_task', { projectID: '', taskID: 'shared', reportToMe: false }],
      ['list_scheduled_tasks', { reportsToMe: false }],
    ] as const;
    const { gw, req, workspaceDir, calls } = await bootHarnessGateway((input, index) => {
      if (index > 1) seen.push(String(input.messages.filter(m => m.role === 'tool').at(-1)?.content));
      const step = actions[index - 1];
      if (!step) return { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Done' } }] };
      return { choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [
        { id: `sub_${index}`, type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } },
      ] } }] };
    });
    await req('PUT', '/api/config/settings', { projects: [{ id: 'p', path: workspaceDir }] });
    const bot = async (name: string) => (await req('POST', '/api/yuri/assistants', { name, providerID: 'openai', modelID: 'gpt-5' })).body.id;
    const me = await bot('Reviewer'), other = await bot('Other');
    const task = { id: 'shared', name: 'Probe', schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' }, execution: { kind: 'script', source: 'return 42' } };
    const tasks = gw.assistants.scheduledTasks;
    const initial = await tasks.upsert('', { ...task, assistantID: other });
    await tasks.upsert('p', { ...task, assistantID: me });
    await req('POST', `/api/yuri/assistants/${me}/messages`, { messageID: 'm_sub', text: '让没关联你的定时任务完成后向你汇报，你汇总一下，有变化再告诉我。' });
    await gw.assistants.assistants.whenSettled(me);
    const firstPrompt = String(calls[0]!.messages.find(m => m.role === 'system')?.content);
    expect(firstPrompt).toContain('reportToMe');
    expect(firstPrompt).toContain('polling');
    expect(calls[0]!.tools).toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: 'load_tools', description: expect.stringContaining('completion subscriptions') }),
    }));
    const listed = (i: number) => JSON.parse(JSON.parse(seen[i]!).content).tasks;
    expect(listed(1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ projectID: 'p', reportsToMe: true }), expect.objectContaining({ projectID: '', reportsToMe: false }),
    ]));
    expect(listed(3)).toContainEqual(expect.objectContaining({ projectID: '', reportsToMe: true }));
    expect(listed(5)).toEqual([expect.objectContaining({ projectID: '', reportsToMe: false })]);
    expect(tasks.get('shared', '').task).toEqual(initial.task);
    expect(gw.assistants.assistants.listScheduledTaskLinks(other)).toHaveLength(1);
    expect(gw.assistants.assistants.listScheduledTaskLinks(me)).toEqual([expect.objectContaining({ projectID: 'p' })]);
  });
  it('wakes only the scheduling assistant with actionable tools and allows silence without a second review', async () => {
    const assistantPrompt = '检查新 issue，按需派发。保留原文 ` ${value} "\n下一行';
    const { gw, req, calls } = await bootHarnessGateway((_input, index) => {
      const step = [
        ['load_tools', { domain: 'yuri.tasks' }],
        ['schedule_task', { name: 'Daily check', script: `await yuri.assistants.send(${JSON.stringify(id)}, ${JSON.stringify(assistantPrompt)});`, kind: 'daily', time: '09:00', timezone: 'UTC' }],
        null,
        ['stay_silent', {}],
      ] as const;
      const tool = step[index - 1];
      if (!tool) return { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Done' } }] };
      return { choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [
        { id: `wake_${index}`, type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } },
      ] } }] };
    });
    const id = (await req('POST', '/api/yuri/assistants', { name: 'Daily', providerID: 'openai', modelID: 'gpt-5' })).body.id;
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'wake_me', text: '每天九点你检查一下新 issue，有需要再开会话' });
    const { assistants, scheduledTasks } = gw.assistants;
    await assistants.whenSettled(id);
    const links = assistants.listScheduledTaskLinks(id);
    expect(links).toHaveLength(1);
    const before = assistants.contactMessages(id, {}).messages;
    const { run } = await scheduledTasks.runNow(String(links[0]!.taskID), '');
    await vi.waitFor(() => expect(scheduledTasks.getRun(run!.id)).toMatchObject({ status: 'success', sessionId: null }));
    await assistants.whenSettled(id);
    expect(calls).toHaveLength(4);
    expect(assistants.contactMessages(id, {}).messages).toEqual(before);
    expect(calls[3]!.messages.filter(m => m.role === 'user').at(-1)?.content).toContain(assistantPrompt);
    for (const name of ['assign_session', 'stay_silent']) {
      expect(calls[3]!.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name }) }));
    }
  });

  it('reviews current and previous script results and allows a silent completion', async () => {
    const { gw, req, calls } = await bootHarnessGateway(() => ({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [
      { id: 'quiet', type: 'function', function: { name: 'stay_silent', arguments: '{}' } },
    ] } }] }));
    const id = (await req('POST', '/api/yuri/assistants', { name: 'Reviewer', providerID: 'openai', modelID: 'gpt-5' })).body.id;
    const tasks = gw.assistants.scheduledTasks;
    const { task } = await tasks.upsert('', { name: 'Probe', assistantID: id, schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
      execution: { kind: 'script', source: 'run.state.count = (run.state.count || 0) + 1; return { count: run.state.count }' } });
    for (const n of [1, 2]) {
      await tasks.runNow(task.id, '');
      await vi.waitFor(() => expect(calls).toHaveLength(n));
      await gw.assistants.assistants.whenSettled(id);
    }
    const review = String(calls[1]!.messages.filter(m => m.role === 'user').at(-1)?.content);
    expect(review).toContain('{"count":2}');
    expect(review).toContain('{"count":1}');
    expect(review).toContain('stay_silent');
    expect(calls[1]!.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'assign_session' }) }));
    expect((await req('GET', `/api/yuri/assistants/${id}/contact/messages`)).body.messages).toEqual([]);
  });

  it('runs Host plugin tools through the script API and projects live task dependencies', async () => {
    let listed: string | undefined;
    const { gw, req } = await bootHarnessGateway((input, index) => {
      if (index < 3) {
        const name = index === 1 ? 'load_tools' : 'list_scheduled_tasks';
        const args = index === 1 ? { domain: 'yuri.tasks' } : {};
        return { choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [
          { id: `list_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ] } }] };
      }
      listed = String(input.messages.find((message) => message.role === 'tool' && message.name === 'list_scheduled_tasks')?.content);
      return { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Done' } }] };
    });
    const manifest = { id: 'demo.tools', name: 'Demo tools', version: '1.0.0', kind: 'yuri-native' as const };
    const calls: YuriToolContext[] = [];
    const read = {
      name: 'read-item', description: 'Read an item.', inputSchema: { type: 'object' }, sensitive: true as const,
      execute: (_input: Record<string, unknown>, ctx?: YuriToolContext) => {
        calls.push(ctx!);
        return Effect.succeed({ label: 'sample payload' });
      },
    };
    const register = (tools: typeof read[]) => gw.pluginHost.register({ manifest, effect: Effect, tools });
    await expect(Effect.runPromise(Effect.flip(register([read, read])))).resolves.toMatchObject({ code: 'PLUGIN_TOOL_DUPLICATE' });
    await expect(Effect.runPromise(Effect.flip(register([{ ...read, name: '__proto__' }])))).resolves.toMatchObject({ code: 'PLUGIN_TOOL_NAME_INVALID' });
    const run = async (source: string) => (await req('POST', '/api/yuri/scripts/run?wait=1', { source })).body.run;
    const source = 'const res = await yuri.plugins["demo.tools"]["read-item"]({}); return Object.keys(res);';
    expect(await run(source)).toMatchObject({ status: 'error', errorCode: 'plugin_unavailable' });
    await Effect.runPromise(register([read]));
    const result = await run(source);
    expect(result).toMatchObject({ status: 'success', result: ['label'], trace: [{ name: 'plugins["demo.tools"]["read-item"]', result: '[redacted]' }] });
    expect(JSON.stringify(result)).not.toContain('sample payload');
    expect(calls[0]).toMatchObject({ caller: { kind: 'user' }, runId: result.id, task: null, surface: 'script', signal: expect.any(AbortSignal) });
    const methods = (await req('GET', '/api/yuri/scripts/api?prefix=plugins')).body.methods;
    expect(methods).toEqual([expect.objectContaining({ name: 'yuri.plugins["demo.tools"]["read-item"]', description: 'Read an item.', inputSchema: { type: 'object' }, source: 'plugin', remote: false })]);
    expect((await run('return await yuri.api.describe("plugins");')).result).toEqual(methods);
    const builtin = (await req('GET', '/api/yuri/scripts/api')).body.methods.filter((method: { source: string }) => method.source === 'builtin');
    const accessible = (await run(`
      const walk = (root, name) => Object.entries(root).flatMap(([key, value]) => {
        if (key === 'plugins') return [];
        const member = name + '.' + key;
        return typeof value === 'function' ? [member] : walk(value, member);
      });
      return walk(yuri, 'yuri').sort();
    `)).result;
    expect(builtin.map((method: { name: string }) => method.name).sort()).toEqual(accessible);
    expect(await run('return await yuri.plugins["demo.tools"]["read-item"]({target:{}});')).toMatchObject({ status: 'error', errorCode: 'remote_unsupported' });
    expect(calls).toHaveLength(1);
    const saved = await req('POST', '/api/yuri/scheduled-tasks', { task: {
      name: 'Uses a plugin', schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' }, execution: {
        kind: 'script', source: `${source}\nawait yuri.mcp.call('unknown', 'read', {}, {});`,
      },
    } });
    expect(saved.status).toBe(201);
    const id = saved.body.task.id;
    expect(saved.body.task).not.toHaveProperty('missingDependencies');
    expect(gw.pluginHost.setToolsEnabled(manifest.id, false)).toBe(true);
    const missing = [{ kind: 'plugin', pluginId: 'demo.tools', tool: 'read-item' }];
    expect((await req('GET', `/api/yuri/scheduled-tasks/${id}`)).body.task.missingDependencies).toEqual(missing);
    expect((await req('GET', '/api/yuri/scheduled-tasks')).body.tasks[0].task.missingDependencies).toEqual(missing);
    expect((await run(`return (await yuri.tasks.get(${JSON.stringify(id)})).task.missingDependencies;`)).result).toEqual(missing);
    expect((await run('return (await yuri.tasks.list()).items[0].task.missingDependencies;')).result).toEqual(missing);
    const assistant = await req('POST', '/api/yuri/assistants', { name: 'Task tester', providerID: 'openai', modelID: 'gpt-5' });
    const assistantID = assistant.body.assistant?.id ?? assistant.body.id;
    expect((await req('POST', `/api/yuri/assistants/${assistantID}/messages`, { parts: [{ type: 'text', text: 'List tasks.' }] })).status).toBe(202);
    await vi.waitFor(() => {
      expect(listed).toBeDefined();
      const output = JSON.parse(JSON.parse(listed!).content);
      expect(output.tasks[0].missingDependencies).toEqual(missing);
    });
    expect(await run(source)).toMatchObject({ status: 'error', errorCode: 'plugin_unavailable' });
    expect((await req('GET', '/api/yuri/scripts/api?prefix=plugins')).body.methods).toEqual([]);
    expect(gw.pluginHost.setToolsEnabled(manifest.id, true)).toBe(true);
    expect((await req('GET', `/api/yuri/scheduled-tasks/${id}`)).body.task).not.toHaveProperty('missingDependencies');
    expect(gw.pluginHost.unregisterTools(manifest.id)).toBe(true);
    expect(await run(source)).toMatchObject({ status: 'error', errorCode: 'plugin_unavailable' });
  });

  it('passes assistant identity and signal to a real Host plugin and cancels an in-flight script plugin', async () => {
    let assistantContext: YuriToolContext | undefined;
    let scriptContext: YuriToolContext | undefined;
    const { gw, req } = await bootHarnessGateway((input, index) => {
      if (index === 1) {
        expect(input.tools?.some((tool) => (tool.function as { name?: string }).name === 'demo_read')).toBe(true);
        return { choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [
          { id: 'plugin_call_1', type: 'function', function: { name: 'demo_read', arguments: '{}' } },
        ] } }] };
      }
      return { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Done' } }] };
    });
    await Effect.runPromise(gw.pluginHost.register({ manifest: { id: 'demo', name: 'Demo tools', version: '1.0.0', kind: 'yuri-native' }, effect: Effect, tools: [
      { name: 'demo_read', description: 'Read a record.', execute: (_input, ctx) => {
        assistantContext = ctx;
        return Effect.succeed({ done: true });
      } },
      { name: 'wait', description: 'Wait until cancelled.', execute: (_input, ctx) => {
        scriptContext = ctx;
        return Effect.never;
      } },
    ] }));
    const created = await req('POST', '/api/yuri/assistants', { name: 'Plugin tester', providerID: 'openai', modelID: 'gpt-5' });
    const assistantID = created.body.assistant?.id ?? created.body.id;
    expect((await req('POST', `/api/yuri/assistants/${assistantID}/messages`, { parts: [{ type: 'text', text: 'Use the tool.' }] })).status).toBe(202);
    await vi.waitFor(() => expect(assistantContext).toMatchObject({ caller: { kind: 'assistant', assistantID }, surface: 'assistant', signal: expect.any(AbortSignal) }));
    const started = await req('POST', '/api/yuri/scripts/run', { source: 'await yuri.plugins.demo.wait({});' });
    const runId = started.body.run.id;
    await vi.waitFor(() => expect(scriptContext?.runId).toBe(runId));
    expect((await req('POST', `/api/yuri/scripts/runs/${runId}/cancel`)).body.cancelled).toBe(true);
    await vi.waitFor(async () => expect((await req('GET', `/api/yuri/scripts/runs/${runId}`)).body.run.status).toBe('cancelled'));
    expect(scriptContext?.signal.aborted).toBe(true);
  });

  it('emits yuri:contact-turn-start / bubble-delta / contact-turn-end, supports notify_user + multi-bubble, and never creates OpenCode sessions', async () => {
    const { gw, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) {
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_notify_1',
                    type: 'function',
                    function: { name: 'notify_user', arguments: JSON.stringify({ text: '正在帮你查一下。' }) },
                  },
                ],
              },
            },
          ],
        };
      }
      const hasNotifyResult = input.messages.some((m) => m.role === 'tool' && m.name === 'notify_user');
      return {
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: hasNotifyResult ? '查到了，结果一切正常。' : 'missing tool result',
            },
          },
        ],
      };
    });

    const events: CanonicalEvent[] = [];
    const subFiber = Effect.runFork(
      gw.eventBus.subscribe().pipe(Stream.runForEach((ev) => Effect.sync(() => void events.push(ev)))),
    );
    await new Promise((r) => setTimeout(r, 20));

    const created = await req('POST', '/api/yuri/assistants', {
      name: 'Yuri',
      providerID: 'openai',
      modelID: 'gpt-5',
      defaultPrompt: 'Always be concise and helpful.',
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    const sent = await req('POST', `/api/yuri/assistants/${id}/messages`, {
      messageID: 'turn_multi_1',
      text: '帮我查一下状态',
    });
    expect(sent.status).toBe(202);
    await gw.assistants.assistants.whenSettled(id);
    await vi.waitFor(() => expect(events.some((e) => e.type === 'yuri:contact-turn-end')).toBe(true));

    await Effect.runPromise(Fiber.interrupt(subFiber));

    const types = events.map((e) => e.type);
    expect(types).toContain('yuri:contact-turn-start');
    expect(types).toContain('yuri:contact-bubble-delta');
    expect(types).toContain('yuri:contact-turn-end');

    const msgs = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    const assistantBubbles = (msgs.body.messages as Array<{ messageID: string; role: string; parts: Array<{ text?: string }> }>)
      .filter((m) => m.role === 'assistant');
    expect(assistantBubbles.map((m) => m.messageID)).toEqual(['turn_multi_1:bubble:1', 'turn_multi_1:bubble:2']);
    expect(assistantBubbles.map((m) => m.parts[0]?.text)).toEqual(['正在帮你查一下。', '查到了，结果一切正常。']);

    // Zero throwaway OpenCode sessions created
    const sessions = await req('GET', '/api/session');
    expect(sessions.body.data).toEqual([]);
  });

  it('preserves three-tier memory across turns, recalls via search_memory/read_memory, and separates clear-memory from clear-chat-history', async () => {
    const { gw, calls, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) {
        return {
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '记住了，项目代号是 PHOENIX-99。' } }],
        };
      }
      if (callIndex === 2) {
        // Use search_memory tool to recall PHOENIX-99
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_mem_1',
                    type: 'function',
                    function: { name: 'search_memory', arguments: JSON.stringify({ query: 'PHOENIX-99' }) },
                  },
                ],
              },
            },
          ],
        };
      }
      if (callIndex === 3) {
        const memToolMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'search_memory');
        const recalled = typeof memToolMsg?.content === 'string' && memToolMsg.content.includes('PHOENIX-99');
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: recalled ? '回忆起代号是 PHOENIX-99。' : '没找到记忆。' },
            },
          ],
        };
      }
      // After clear-memory: prior turns must NOT appear in history messages
      const leakedPhoenix = input.messages.some(
        (m) => m.role !== 'system' && typeof m.content === 'string' && m.content.includes('PHOENIX-99'),
      );
      return {
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: leakedPhoenix ? 'LEAKED' : '记忆已清空，不记得之前的代号。' },
          },
        ],
      };
    });

    const created = await req('POST', '/api/yuri/assistants', {
      name: 'Memory Bot',
      providerID: 'openai',
      modelID: 'gpt-5',
      defaultPrompt: 'Track user project codenames.',
    });
    const id = created.body.id as string;

    // Turn 1: establish memory
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_mem_1', text: '我们的代号是 PHOENIX-99' });
    await gw.assistants.assistants.whenSettled(id);
    // Verify defaultPrompt was included in system prompt
    expect(String(calls[0]?.messages[0]?.content ?? '')).toContain('Track user project codenames.');

    // Turn 2: recall via search_memory tool
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_mem_2', text: '刚才的代号是什么？' });
    await gw.assistants.assistants.whenSettled(id);
    const msgsBeforeClear = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    expect(
      (msgsBeforeClear.body.messages as Array<{ parts: Array<{ text?: string }> }>).some((m) =>
        m.parts[0]?.text?.includes('回忆起代号是 PHOENIX-99'),
      ),
    ).toBe(true);

    // Clear memory ONLY — UI transcript stays intact, but LLM context boundary excludes prior turns
    const clearMemRes = await req('POST', `/api/yuri/assistants/${id}/contact/clear-memory`);
    expect(clearMemRes.status).toBe(200);
    expect(clearMemRes.body.memoryCleared).toBe(true);

    const msgsAfterClearMem = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    expect(msgsAfterClearMem.body.messages.length).toBeGreaterThanOrEqual(4); // UI history preserved!

    // Turn 3: verify LLM context no longer sees PHOENIX-99
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_mem_3', text: '还记得代号吗？' });
    await gw.assistants.assistants.whenSettled(id);
    const msgsAfterTurn3 = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    expect(
      (msgsAfterTurn3.body.messages as Array<{ parts: Array<{ text?: string }> }>).some((m) =>
        m.parts[0]?.text?.includes('记忆已清空'),
      ),
    ).toBe(true);
  });

  it('persists error rows without polluting preview/unread and clears them atomically on next turn', async () => {
    const { gw, req } = await bootHarnessGateway(async (_input, callIndex) => {
      if (callIndex === 1) {
        throw Object.assign(new Error('Provider overloaded'), { code: 'upstream_error' });
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '恢复正常了！' } }],
      };
    });

    const created = await req('POST', '/api/yuri/assistants', {
      name: 'Resilient Bot',
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    const id = created.body.id as string;

    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_err_1', text: '触发失败' });
    await gw.assistants.assistants.whenSettled(id);

    const snapAfterErr = await req('GET', '/api/yuri/assistants/snapshot');
    const dtoAfterErr = (snapAfterErr.body.assistants as Array<Record<string, unknown>>)[0]!;
    expect(dtoAfterErr.unreadCount).toBe(0);
    expect(JSON.stringify(dtoAfterErr.latestMessagePreview)).not.toContain('Provider overloaded');

    const msgsAfterErr = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    expect(
      (msgsAfterErr.body.messages as Array<{ messageID: string; status: string }>).some(
        (m) => m.messageID === 'm_err_1:error' && m.status === 'error',
      ),
    ).toBe(true);

    // Next turn succeeds and atomically clears prior error row
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_ok_2', text: '再试一次' });
    await gw.assistants.assistants.whenSettled(id);

    const msgsAfterRecovery = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    expect(
      (msgsAfterRecovery.body.messages as Array<{ messageID: string }>).some((m) => m.messageID === 'm_err_1:error'),
    ).toBe(false);
    expect(
      (msgsAfterRecovery.body.messages as Array<{ parts: Array<{ text?: string }> }>).some((m) =>
        m.parts[0]?.text?.includes('恢复正常了！'),
      ),
    ).toBe(true);
  });

  it('keeps normal tools and stay_silent when a watched worker session settles', async () => {
    let reviewToolsSawBash = false;
    const { gw, req } = await bootHarnessGateway(async (input) => {
      const toolNames = (input.tools ?? []).map((t: any) => t?.function?.name);
      if (toolNames.includes('stay_silent')) {
        reviewToolsSawBash = toolNames.includes('bash') || toolNames.includes('write');
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_silent', type: 'function', function: { name: 'stay_silent', arguments: '{}' } }],
              },
            },
          ],
        };
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      };
    });

    const created = await req('POST', '/api/yuri/assistants', {
      name: 'Watcher Bot',
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    const id = created.body.id as string;

    // Append a watched session card
    const cardRes = await req('POST', `/api/yuri/assistants/${id}/contact/cards`, {
      cardType: 'session',
      sessionID: 'ses_worker_bg_1',
      title: 'Background worker',
      directory: '/tmp/proj',
    });
    expect(cardRes.status).toBe(201);

    const events: CanonicalEvent[] = [];
    const subFiber = Effect.runFork(
      gw.eventBus.subscribe().pipe(Stream.runForEach((ev) => Effect.sync(() => void events.push(ev)))),
    );
    await new Promise((r) => setTimeout(r, 20));

    // Simulate worker completion on CanonicalEventBus
    await Effect.runPromise(
      gw.eventBus.publish({
        type: 'session.execution.succeeded',
        sessionId: 'ses_worker_bg_1',
        properties: { sessionID: 'ses_worker_bg_1' },
        persist: false,
      }),
    );

    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 'yuri:contact-turn-end' && e.properties.silent === true)).toBe(true),
    );
    await Effect.runPromise(Fiber.interrupt(subFiber));

    expect(reviewToolsSawBash).toBe(true);
    const msgs = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    expect((msgs.body.messages as Array<{ role: string }>).length).toBe(1); // Only the original card
  });

  it('P0-1 & P0-3: assign_session works end-to-end without auto-card, and reference_resource explicitly publishes the session card', async () => {
    let createdSessionID = '';
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const { gw, workspaceDir, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) {
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_assign_1',
                    type: 'function',
                    function: {
                      name: 'assign_session',
                      arguments: JSON.stringify({
                        projectPath: workspaceDir,
                        prompt: 'Implement health endpoint',
                        title: 'Health Endpoint Task',
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      if (callIndex === 2) {
        const assignToolMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'assign_session');
        const outer = JSON.parse(String(assignToolMsg?.content ?? '{}')) as { content?: string };
        const parsed = JSON.parse(String(outer.content ?? '{}')) as {
          assigned?: { sessionID?: string };
          reference?: { sessionID?: string };
        };
        createdSessionID = parsed.assigned?.sessionID ?? parsed.reference?.sessionID ?? '';
        // After assign_session succeeds, call reference_resource explicitly to publish the card.
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_ref_1',
                    type: 'function',
                    function: {
                      name: 'reference_resource',
                      arguments: JSON.stringify({
                        cardType: 'session',
                        sessionID: createdSessionID,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      const toolNames = (input.tools ?? []).map((t: any) => t?.function?.name);
      if (toolNames.includes('stay_silent')) {
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_silent_end', type: 'function', function: { name: 'stay_silent', arguments: '{}' } }],
              },
            },
          ],
        };
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '已为你派发编码任务。' } }],
      };
    }, {
      runtimeOptions: {
        turnExecutor: async () => {
          await workerGate;
          return { text: 'Implemented /health endpoint.' };
        },
      },
    });

    // Register workspaceDir as a project so assign_session authorizes it
    await req('PUT', '/api/config/settings', {
      projects: [{ id: 'prj_test', path: workspaceDir, label: 'Test Repo' }],
    });

    const created = await req('POST', '/api/yuri/assistants', {
      name: 'Assign Bot',
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    const id = created.body.id as string;

    const sendRes = await req('POST', `/api/yuri/assistants/${id}/messages`, {
      messageID: 'm_assign_1',
      text: '帮我在测试仓库里实现健康检查接口',
    });
    expect(sendRes.status).toBe(202);
    await gw.assistants.assistants.whenSettled(id);

    expect(createdSessionID).toBeTruthy();
    const msgs = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    const list = msgs.body.messages as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const cardMessages = list.filter((m) => m.parts.some((p) => p.type === 'card' && p.cardType === 'session'));
    // Exactly one card published via reference_resource (no duplicate auto-card from assignWork)
    expect(cardMessages).toHaveLength(1);
    expect(cardMessages[0]!.parts[0]!.sessionID).toBe(createdSessionID);
    expect(cardMessages[0]!.parts[0]!.directory).toBe(fs.realpathSync(workspaceDir));

    // While worker is still running, watch is active in snapshot assignedSessionIDs
    const snapBusy = await req('GET', '/api/yuri/assistants/snapshot');
    const dtoBusy = (snapBusy.body.assistants as Array<Record<string, unknown>>).find((a) => a.id === id)!;
    expect(dtoBusy.assignedSessionIDs).toContain(createdSessionID);

    // Release worker -> watch automatically settles and clears assignedSessionIDs
    releaseWorker();
    await vi.waitFor(async () => {
      const snapDone = await req('GET', '/api/yuri/assistants/snapshot');
      const dtoDone = (snapDone.body.assistants as Array<Record<string, unknown>>).find((a) => a.id === id)!;
      expect(dtoDone.assignedSessionIDs).toEqual([]);
    });
  });

  it('P0-2 & P1-5: attachment HTTP lifecycle (201 PUT, receipt, inline+ETag GET, DELETE retire) and model materialization', async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    let modelSawDataUrl = '';
    const { gw, base, token, req } = await bootHarnessGateway(async (input) => {
      for (const msg of input.messages as ReadonlyArray<Record<string, any>>) {
        if (Array.isArray(msg.parts)) {
          for (const part of msg.parts as Array<Record<string, any>>) {
            if (part?.type === 'file' && typeof part.url === 'string') {
              modelSawDataUrl = part.url;
            }
          }
        }
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '收到你的 PNG 图片了。' } }],
      };
    });

    const created = await req('POST', '/api/yuri/assistants', {
      name: 'Vision Bot',
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    const id = created.body.id as string;

    // 1. PUT upload returns 201 and descriptor without filesystem path
    const putRes = await fetch(`${base}/api/yuri/assistants/${id}/contact/attachments/uploads/up_png_1`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'image/png',
        'X-Attachment-Filename': encodeURIComponent('shot.png'),
      },
      body: pngBytes,
    });
    expect(putRes.status).toBe(201);
    const descriptor = (await putRes.json()) as Record<string, unknown>;
    expect(descriptor.attachmentID).toBeTruthy();
    expect(descriptor.mime).toBe('image/png');
    expect(descriptor.path).toBeUndefined();

    // 2. GET receipt returns committed state
    const receiptRes = await req('GET', `/api/yuri/assistants/${id}/contact/attachments/uploads/up_png_1`);
    expect(receiptRes.status).toBe(200);
    expect(receiptRes.body.state).toBe('committed');
    expect(receiptRes.body.descriptor.attachmentID).toBe(descriptor.attachmentID);

    // 3. GET download returns inline Content-Disposition for safe image + ETag + Content-Length
    const getRes = await fetch(`${base}/api/yuri/assistants/${id}/contact/attachments/${descriptor.attachmentID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-disposition')).toContain('inline');
    expect(getRes.headers.get('etag')).toBe(`"${descriptor.sha256}"`);
    expect(getRes.headers.get('content-length')).toBe(String(pngBytes.length));

    // 4. Send message referencing attachmentID -> model receives materialized data:image/png;base64,...
    const sendRes = await req('POST', `/api/yuri/assistants/${id}/messages`, {
      messageID: 'm_img_1',
      parts: [
        { type: 'text', text: '看看这张图' },
        { type: 'file', attachmentID: descriptor.attachmentID },
      ],
    });
    expect(sendRes.status).toBe(202);
    await gw.assistants.assistants.whenSettled(id);
    expect(modelSawDataUrl).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);

    // 5. Retire a second unused upload via DELETE
    const put2 = await fetch(`${base}/api/yuri/assistants/${id}/contact/attachments/uploads/up_retire_1`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body: 'temporary',
    });
    expect(put2.status).toBe(201);
    const delRes = await req('DELETE', `/api/yuri/assistants/${id}/contact/attachments/uploads/up_retire_1`, {});
    expect(delRes.status).toBe(200);
    const receiptAfterRetire = await req('GET', `/api/yuri/assistants/${id}/contact/attachments/uploads/up_retire_1`);
    expect(receiptAfterRetire.body.state).toBe('retired');
  });

  it('P0-4: POST /contact/dm returns 201 and runs full non-readOnly delegated turn with wrapped userText (only project watch disabled)', async () => {
    let recipientToolNames: string[] = [];
    let recipientLastUserContent = '';
    const { gw, req } = await bootHarnessGateway(async (input) => {
      recipientToolNames = (input.tools ?? []).map((t: any) => t?.function?.name);
      const userMsgs = input.messages.filter((m) => m.role === 'user');
      recipientLastUserContent = String(userMsgs[userMsgs.length - 1]?.content ?? '');
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '收到委托，我来处理。' } }],
      };
    });

    const a1 = await req('POST', '/api/yuri/assistants', { name: 'Lead Bot', providerID: 'openai', modelID: 'gpt-5' });
    const a2 = await req('POST', '/api/yuri/assistants', { name: 'Worker Bot', providerID: 'openai', modelID: 'gpt-5' });
    const leadId = a1.body.id as string;
    const workerId = a2.body.id as string;

    const dmRes = await req('POST', `/api/yuri/assistants/${leadId}/contact/dm`, {
      toAssistantID: workerId,
      messageID: 'peer_dm_1',
      text: '请检查部署脚本',
    });
    expect(dmRes.status).toBe(201);
    await gw.assistants.assistants.whenSettled(workerId);

    // Full non-readOnly tools available (assign_session, read, write, bash), NOT readOnly-stripped; only configure_project_session_watch omitted
    expect(recipientToolNames).toContain('assign_session');
    expect(recipientToolNames).toContain('read');
    expect(recipientToolNames).not.toContain('configure_project_session_watch');
    expect(recipientLastUserContent).toContain('[Incoming delegated message from assistant "Lead Bot"');
    expect(recipientLastUserContent).toContain('请检查部署脚本');
  });

  it('P0-6: clear_chat_history tool bumps generation and invalidates stale read watermarks (409)', async () => {
    const { gw, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) {
        return {
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '你好！' } }],
        };
      }
      if (callIndex === 2) {
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call_reset_1', type: 'function', function: { name: 'clear_chat_history', arguments: '{}' } },
                ],
              },
            },
          ],
        };
      }
      const hasResetResult = input.messages.some((m) => m.role === 'tool' && m.name === 'clear_chat_history');
      return {
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: hasResetResult ? '已清空所有聊天记录。' : 'failed' },
          },
        ],
      };
    });

    const created = await req('POST', '/api/yuri/assistants', { name: 'Reset Bot', providerID: 'openai', modelID: 'gpt-5' });
    const id = created.body.id as string;

    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_r_1', text: '第一句' });
    await gw.assistants.assistants.whenSettled(id);
    const beforeSnap = await req('GET', '/api/yuri/assistants/snapshot');
    const oldTip = (beforeSnap.body.assistants as Array<any>)[0].readTip;
    expect(oldTip.generation).toBe(0);

    // Trigger clear_chat_history tool during turn 2
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_r_2', text: '帮我彻底清空聊天记录' });
    await gw.assistants.assistants.whenSettled(id);

    const afterSnap = await req('GET', '/api/yuri/assistants/snapshot');
    const newTip = (afterSnap.body.assistants as Array<any>)[0].readTip;
    expect(newTip.generation).toBe(1);

    // Marking read with stale generation must fail closed with 409
    const staleRead = await req('POST', `/api/yuri/assistants/${id}/contact/read`, oldTip);
    expect(staleRead.status).toBe(409);
  });

  it('P0-3 & P1-6: update_assistant_settings honors target assistant and activeContactTurn DTO matches UI object contract', async () => {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let observedActiveTurn: Record<string, unknown> | null = null;

    const { gw, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) {
        await turnGate;
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_upd_1',
                    type: 'function',
                    function: {
                      name: 'update_assistant_settings',
                      arguments: JSON.stringify({
                        to: 'Target Bot',
                        settings: { defaultPrompt: 'Updated persona from peer!' },
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      const toolMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'update_assistant_settings');
      const ok = typeof toolMsg?.content === 'string' && toolMsg.content.includes('"updated":true');
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: ok ? '已更新目标助手设置。' : '更新失败' } }],
      };
    });

    const a1 = await req('POST', '/api/yuri/assistants', { name: 'Admin Bot', providerID: 'openai', modelID: 'gpt-5' });
    const a2 = await req('POST', '/api/yuri/assistants', { name: 'Target Bot', providerID: 'openai', modelID: 'gpt-5' });
    const adminId = a1.body.id as string;
    const targetId = a2.body.id as string;

    await req('POST', `/api/yuri/assistants/${adminId}/messages`, { messageID: 'm_upd_1', text: '更新 Target Bot 的设定' });

    // While running, snapshot must expose structured activeContactTurn object matching UI parseAssistantDTO
    const midSnap = await req('GET', '/api/yuri/assistants/snapshot');
    const adminMid = (midSnap.body.assistants as Array<Record<string, any>>).find((a) => a.id === adminId)!;
    observedActiveTurn = adminMid.activeContactTurn;
    expect(adminMid.working).toBe(true);
    expect(observedActiveTurn).toMatchObject({
      turnID: 'm_upd_1',
      messageID: 'm_upd_1',
      status: 'running',
      admittedAt: expect.any(Number),
    });

    releaseTurn();
    await gw.assistants.assistants.whenSettled(adminId);

    // Target Bot (not Admin Bot) must have its defaultPrompt updated!
    const finalSnap = await req('GET', '/api/yuri/assistants/snapshot');
    const targetFinal = (finalSnap.body.assistants as Array<Record<string, any>>).find((a) => a.id === targetId)!;
    const adminFinal = (finalSnap.body.assistants as Array<Record<string, any>>).find((a) => a.id === adminId)!;
    expect(targetFinal.defaultPrompt).toBe('Updated persona from peer!');
    expect(adminFinal.defaultPrompt).toBe('');
    expect(adminFinal.activeContactTurn).toBeNull();
    expect(adminFinal.working).toBe(false);
  });

  it('P1-1 & P1-2: ensureDefaultAssistant uses LlmGateway catalog and SSE bubble-delta always precedes contact-turn-end', async () => {
    const { gw, req } = await bootHarnessGateway(async () => ({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '第一段。\n\n第二段。' } }],
    }));

    // GET /api/yuri/assistants triggers ensureDefaultAssistant using llmDelegate.catalog()
    const listRes = await req('GET', '/api/yuri/assistants');
    expect(listRes.status).toBe(200);
    expect(listRes.body.assistants).toHaveLength(1);
    expect(listRes.body.assistants[0]).toMatchObject({
      name: 'Yuri',
      pinnedAt: expect.any(Number),
      avatarSeed: expect.stringMatching(/^yuri-avatar:v1:round:capsule:[a-z]+:neutral:1:/),
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    const yuriId = listRes.body.assistants[0].id as string;
    const snapshot = await req('GET', '/api/yuri/assistants/snapshot');
    expect(snapshot.body.assistants[0].avatarSeed).toBe(listRes.body.assistants[0].avatarSeed);

    // Capability exposes serverInstanceID and archiveMetadataAvailable
    const capRes = await req('GET', '/api/yuri/assistants/capability');
    expect(capRes.status).toBe(200);
    expect(capRes.body.archiveMetadataAvailable).toBe(true);
    expect(typeof capRes.body.serverInstanceID).toBe('string');

    // Verify strict SSE ordering: all bubble-delta events precede contact-turn-end
    const events: CanonicalEvent[] = [];
    const subFiber = Effect.runFork(
      gw.eventBus.subscribe().pipe(Stream.runForEach((ev) => Effect.sync(() => void events.push(ev)))),
    );
    await new Promise((r) => setTimeout(r, 20));

    await req('POST', `/api/yuri/assistants/${yuriId}/messages`, { messageID: 'm_order_1', text: '测试顺序' });
    await gw.assistants.assistants.whenSettled(yuriId);
    await vi.waitFor(() => expect(events.some((e) => e.type === 'yuri:contact-turn-end')).toBe(true));
    await Effect.runPromise(Fiber.interrupt(subFiber));

    const endIdx = events.findIndex((e) => e.type === 'yuri:contact-turn-end');
    const lastDeltaIdx = events.reduce((acc, e, idx) => (e.type === 'yuri:contact-bubble-delta' ? idx : acc), -1);
    expect(lastDeltaIdx).toBeGreaterThanOrEqual(0);
    expect(lastDeltaIdx).toBeLessThan(endIdx);
  });

  it('P0-6: session.status idle settlement updates session card status and bumps snapshot revision', async () => {
    const { gw, req } = await bootHarnessGateway(async () => ({
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_s', type: 'function', function: { name: 'stay_silent', arguments: '{}' } }],
          },
        },
      ],
    }));

    const created = await req('POST', '/api/yuri/assistants', { name: 'Status Bot', providerID: 'openai', modelID: 'gpt-5' });
    const id = created.body.id as string;
    await req('POST', `/api/yuri/assistants/${id}/contact/cards`, {
      cardType: 'session',
      sessionID: 'ses_status_idle_1',
      title: 'Status Worker',
      directory: '/tmp/status-proj',
    });

    const revBefore = (await req('GET', '/api/yuri/assistants/snapshot')).body.revision as number;

    await Effect.runPromise(
      gw.eventBus.publish({
        type: 'session.status',
        sessionId: 'ses_status_idle_1',
        properties: { sessionID: 'ses_status_idle_1', status: { type: 'idle' } },
        persist: false,
      }),
    );

    await vi.waitFor(async () => {
      const msgs = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
      expect(msgs.body.messages[0].parts[0].status).toBe('complete');
    });
    const revAfter = (await req('GET', '/api/yuri/assistants/snapshot')).body.revision as number;
    expect(revAfter).toBeGreaterThan(revBefore);
  });

  it('Round 2 P0-1: allows assigning and binding workspacePath to an external registered project outside opencodeWorkspaceDir', async () => {
    const externalRepoDir = makeTempDir('yuri-ext-project-');
    let assignedDirectory = '';
    const { gw, req } = await bootHarnessGateway(
      async (input, callIndex) => {
        if (callIndex === 1) {
          return {
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_ext_assign',
                      type: 'function',
                      function: {
                        name: 'assign_session',
                        arguments: JSON.stringify({
                          projectPath: externalRepoDir,
                          prompt: 'Check external repo',
                          title: 'External Repo Check',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        const toolMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'assign_session');
        if (toolMsg) {
          const outer = JSON.parse(String(toolMsg.content ?? '{}')) as { content?: string };
          const parsed = JSON.parse(String(outer.content ?? '{}')) as { assigned?: { directory?: string } };
          assignedDirectory = parsed.assigned?.directory ?? '';
        }
        return {
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '已在外部项目创建会话。' } }],
        };
      },
      {
        runtimeOptions: {
          turnExecutor: async () => ({ text: 'Checked external repo.' }),
        },
      },
    );

    // Register externalRepoDir (completely separate from opencodeWorkspaceDir!)
    await req('PUT', '/api/config/settings', {
      projects: [{ id: 'prj_ext', path: externalRepoDir, label: 'External Repo' }],
    });

    // Creating an assistant bound to externalRepoDir must succeed (not 403 workspace_forbidden)
    const created = await req('POST', '/api/yuri/assistants', {
      name: 'External Bot',
      providerID: 'openai',
      modelID: 'gpt-5',
      workspacePath: externalRepoDir,
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_ext_1', text: '去外部仓库建一个会话' });
    await gw.assistants.assistants.whenSettled(id);
    expect(assignedDirectory).toBe(fs.realpathSync(externalRepoDir));
  });

  it('Round 2 P0-2: list_models returns connected models with providerName from LlmGateway catalog', async () => {
    let modelToolOutput = '';
    const { gw, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) {
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_models_1', type: 'function', function: { name: 'list_models', arguments: '{}' } }],
              },
            },
          ],
        };
      }
      const toolMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'list_models');
      modelToolOutput = String(toolMsg?.content ?? '');
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '可用模型是 openai/gpt-5。' } }],
      };
    });

    const created = await req('POST', '/api/yuri/assistants', { name: 'Catalog Bot', providerID: 'openai', modelID: 'gpt-5' });
    const id = created.body.id as string;
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_models_1', text: '有哪些可用模型？' });
    await gw.assistants.assistants.whenSettled(id);

    const modelInner = (JSON.parse(modelToolOutput) as { content?: string }).content ?? '';
    expect(modelInner).toContain('providerID="openai"');
    expect(modelInner).toContain('modelID="gpt-5"');
    expect(modelInner).toContain('providerName="OpenAI"');
  });

  it('Round 2 P0-3: full schedule_task -> list_scheduled_tasks -> update_scheduled_task -> reference_resource(schedule) flow', async () => {
    let createdTaskID = '';
    let listedTasksRaw = '';
    let updatedTaskRaw = '';
    const { gw, workspaceDir, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) {
        // Load yuri.tasks capability group first
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c_load_tasks', type: 'function', function: { name: 'load_tools', arguments: JSON.stringify({ domain: 'yuri.tasks' }) } },
                ],
              },
            },
          ],
        };
      }
      if (callIndex === 2) {
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'c_sched_1',
                    type: 'function',
                    function: {
                      name: 'schedule_task',
                      arguments: JSON.stringify({
                        name: 'Daily Digest',
                        prompt: 'Check CI status',
                        kind: 'daily',
                        time: '09:00',
                        timezone: 'Asia/Shanghai',
                        projectPath: workspaceDir,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      if (callIndex === 3) {
        const schedMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'schedule_task');
        const outer = JSON.parse(String(schedMsg?.content ?? '{}')) as { content?: string };
        const parsed = JSON.parse(String(outer.content ?? '{}')) as { reference?: { taskID?: string } };
        createdTaskID = parsed.reference?.taskID ?? '';
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c_list_sched', type: 'function', function: { name: 'list_scheduled_tasks', arguments: '{}' } },
                ],
              },
            },
          ],
        };
      }
      if (callIndex === 4) {
        const listMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'list_scheduled_tasks');
        listedTasksRaw = String(listMsg?.content ?? '');
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'c_upd_sched',
                    type: 'function',
                    function: {
                      name: 'update_scheduled_task',
                      arguments: JSON.stringify({
                        projectID: 'prj_sched',
                        taskID: createdTaskID,
                        enabled: 'false',
                        time: '10:30',
                        prompt: 'Check CI status v2',
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      if (callIndex === 5) {
        const updMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'update_scheduled_task');
        updatedTaskRaw = String(updMsg?.content ?? '');
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'c_ref_sched',
                    type: 'function',
                    function: {
                      name: 'reference_resource',
                      arguments: JSON.stringify({
                        cardType: 'schedule',
                        projectID: 'prj_sched',
                        taskID: createdTaskID,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '定时任务已创建并暂停，卡片已发送。' } }],
      };
    });

    await req('PUT', '/api/config/settings', {
      projects: [{ id: 'prj_sched', path: workspaceDir, label: 'Sched Repo' }],
    });
    const created = await req('POST', '/api/yuri/assistants', { name: 'Cron Bot', providerID: 'openai', modelID: 'gpt-5' });
    const id = created.body.id as string;

    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_sched_1', text: '每天早上9点检查 CI，然后暂停它并发卡片' });
    await gw.assistants.assistants.whenSettled(id);

    expect(createdTaskID).toBeTruthy();
    expect(listedTasksRaw).toContain('Daily Digest');
    expect(listedTasksRaw).toContain(createdTaskID);
    const updatedInner = JSON.parse((JSON.parse(updatedTaskRaw) as { content?: string }).content ?? '{}') as {
      updated?: boolean;
      task?: { enabled?: boolean; kind?: string; sourcePreview?: string; schedule?: { kind?: string; times?: string[] } };
    };
    expect(updatedInner.updated).toBe(true);
    expect(updatedInner.task?.enabled).toBe(false);
    expect(updatedInner.task?.schedule).toMatchObject({ kind: 'daily', times: ['10:30'] });
    expect(updatedInner.task).toMatchObject({ kind: 'script', sourcePreview: expect.stringContaining('const model') });

    const msgs = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    const cards = (msgs.body.messages as Array<{ parts: Array<Record<string, unknown>> }>).flatMap((m) =>
      m.parts.filter((p) => p.type === 'card' && p.cardType === 'schedule'),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]!.taskID).toBe(createdTaskID);
    expect(cards[0]!.projectID).toBe('prj_sched');
  });

  it('schedule_task script form -> list_scheduled_tasks / update_scheduled_task show kind=script with a source preview', async () => {
    const toolCall = (id: string, name: string, args: unknown): CleanLlmCompletionResponse => ({
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
    });
    const toolText = (input: CleanLlmCompletionInput, name: string) => {
      const msg = input.messages.find((m) => m.role === 'tool' && m.name === name);
      const outer = JSON.parse(String(msg?.content ?? '{}')) as { content?: string };
      return String(outer.content ?? '');
    };
    let taskID = '';
    let created = '';
    let listed = '';
    let updated = '';
    const { gw, workspaceDir, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) return toolCall('c1', 'load_tools', { domain: 'yuri.tasks' });
      if (callIndex === 2) {
        return toolCall('c2', 'schedule_task', {
          name: 'Script Digest', script: '// nightly check\nreturn { ok: true };', kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai', projectPath: workspaceDir,
        });
      }
      if (callIndex === 3) {
        created = toolText(input, 'schedule_task');
        taskID = (JSON.parse(created) as { reference?: { taskID?: string } }).reference?.taskID ?? '';
        return toolCall('c3', 'list_scheduled_tasks', { query: 'nightly' });
      }
      if (callIndex === 4) {
        listed = toolText(input, 'list_scheduled_tasks');
        return toolCall('c4', 'update_scheduled_task', { projectID: 'prj_sched', taskID, script: 'return 2;' });
      }
      if (callIndex === 5) {
        updated = toolText(input, 'update_scheduled_task');
        return toolCall('c5', 'run_script', { source: 'return 1' });
      }
      return { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '完成。' } }] };
    });
    await req('PUT', '/api/config/settings', { projects: [{ id: 'prj_sched', path: workspaceDir, label: 'Sched Repo' }] });
    const bot = await req('POST', '/api/yuri/assistants', { name: 'Script Bot', providerID: 'openai', modelID: 'gpt-5' });
    const id = bot.body.id as string;
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_script_1', text: '建一个脚本定时任务' });
    await gw.assistants.assistants.whenSettled(id);

    expect(taskID).toBeTruthy();
    expect(JSON.parse(created).task).toMatchObject({ kind: 'script', sourcePreview: '// nightly check…' });
    const listedTask = (JSON.parse(listed) as { tasks: Array<Record<string, unknown>> }).tasks.find((t) => t.id === taskID);
    expect(listedTask).toMatchObject({ kind: 'script', sourcePreview: '// nightly check…' });
    expect(listedTask).not.toHaveProperty('promptPreview');
    expect(JSON.parse(updated).task).toMatchObject({ kind: 'script', sourcePreview: 'return 2;' });
  });

  it('schedule_task script without a project creates a global task owned by the assistant: list, scope, update and result report all work', async () => {
    const toolCall = (id: string, name: string, args: unknown): CleanLlmCompletionResponse => ({
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
    });
    const lastToolText = (input: CleanLlmCompletionInput, name: string) => {
      const msgs = input.messages.filter((m) => m.role === 'tool' && m.name === name);
      const outer = JSON.parse(String(msgs[msgs.length - 1]?.content ?? '{}')) as { content?: string };
      return String(outer.content ?? '');
    };
    let taskID = '';
    const seen: Record<string, string> = {};
    const { gw, workspaceDir, req } = await bootHarnessGateway(async (input, callIndex) => {
      if (callIndex === 1) return toolCall('c1', 'load_tools', { domain: 'yuri.tasks' });
      if (callIndex === 2) return toolCall('c2', 'schedule_task', { name: 'Global Probe', script: '// global\nreturn 1;', kind: 'daily', time: '08:00', timezone: 'UTC' });
      if (callIndex === 3) {
        seen.created = lastToolText(input, 'schedule_task');
        taskID = (JSON.parse(seen.created) as { task?: { id?: string } }).task?.id ?? '';
        return toolCall('c3', 'list_scheduled_tasks', {});
      }
      if (callIndex === 4) {
        seen.listedAll = lastToolText(input, 'list_scheduled_tasks');
        return toolCall('c4', 'list_scheduled_tasks', { projectPath: workspaceDir });
      }
      if (callIndex === 5) {
        seen.listedScoped = lastToolText(input, 'list_scheduled_tasks');
        return toolCall('c5', 'update_scheduled_task', { projectID: '', taskID, script: 'return 2;' });
      }
      if (callIndex === 6) {
        seen.updated = lastToolText(input, 'update_scheduled_task');
        return toolCall('c6', 'reference_resource', { cardType: 'schedule', taskID, projectID: '' });
      }
      if (callIndex === 7) {
        seen.referenced = lastToolText(input, 'reference_resource');
        return toolCall('c7', 'schedule_task', { name: 'Needs project', prompt: 'do it', projectPath: '/nonexistent/project' });
      }
      return { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '完成。' } }] };
    });
    await req('PUT', '/api/config/settings', { projects: [{ id: 'prj_sched', path: workspaceDir, label: 'Sched Repo' }] });
    const bot = await req('POST', '/api/yuri/assistants', { name: 'Global Bot', providerID: 'openai', modelID: 'gpt-5' });
    const id = bot.body.id as string;
    await req('POST', `/api/yuri/assistants/${id}/messages`, { messageID: 'm_global_1', text: '建一个全局脚本任务' });
    await gw.assistants.assistants.whenSettled(id);

    expect(taskID).toBeTruthy();
    const created = JSON.parse(seen.created) as Record<string, any>;
    expect(created.task).toMatchObject({ projectID: '', scope: 'global', kind: 'script' });
    expect(created.reference).toEqual({ cardType: 'schedule', taskID, projectID: '' });
    expect(created.guidance).toContain('projectID ""');

    const listedAll = (JSON.parse(seen.listedAll) as { tasks: Array<Record<string, unknown>> }).tasks;
    expect(listedAll.find((t) => t.id === taskID)).toMatchObject({ projectID: '', scope: 'global', kind: 'script' });
    const listedScoped = (JSON.parse(seen.listedScoped) as { tasks: Array<Record<string, unknown>> }).tasks;
    expect(listedScoped.some((t) => t.id === taskID)).toBe(false);

    expect(JSON.parse(seen.updated).task).toMatchObject({ id: taskID, projectID: '', sourcePreview: 'return 2;' });

    const links = gw.assistants.assistants.listScheduledTaskLinks(id);
    expect(links).toEqual([expect.objectContaining({ projectID: '', taskID })]);
    const reported = await gw.assistants.assistants.reportScheduledTaskResult({
      id: 'run_global_1', projectId: '', taskId: taskID, taskName: 'Global Probe', status: 'success', error: null, prompt: null,
    });
    expect(reported).toBe(true);
    await gw.assistants.assistants.whenSettled(id);

    const route = await req('GET', `/api/yuri/assistants/${id}/scheduled-tasks`);
    expect(route.body.tasks[0]).toMatchObject({ projectID: '', taskID, task: { id: taskID } });

    const msgs = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
    const cards = (msgs.body.messages as Array<{ parts: Array<Record<string, unknown>> }>).flatMap((m) =>
      m.parts.filter((p) => p.type === 'card' && p.cardType === 'schedule'),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ taskID, projectID: '', name: 'Global Probe' });

    const deleted = await req('DELETE', `/api/yuri/scheduled-tasks/${taskID}`);
    expect(deleted.status).toBe(200);
    expect(gw.assistants.assistants.listScheduledTaskLinks(id)).toEqual([]);
    expect(
      await gw.assistants.assistants.reportScheduledTaskResult({
        id: 'run_global_2', projectId: '', taskId: taskID, taskName: 'Global Probe', status: 'success', error: null, prompt: null,
      }),
    ).toBe(false);
  });

  it('Round 2 P1-1: remote yuri:host-event with target triple settles remote session watch and updates card status', async () => {
    const { gw, req } = await bootHarnessGateway(async () => ({
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'c_rem_silent', type: 'function', function: { name: 'stay_silent', arguments: '{}' } }],
          },
        },
      ],
    }));

    const created = await req('POST', '/api/yuri/assistants', { name: 'Remote Bot', providerID: 'openai', modelID: 'gpt-5' });
    const id = created.body.id as string;
    const remoteTarget = { hubId: 'hub_1', hostId: 'host_mac', instanceId: 'inst_mac_1' };

    const cardRes = await req('POST', `/api/yuri/assistants/${id}/contact/cards`, {
      cardType: 'session',
      sessionID: 'ses_remote_watch_1',
      title: 'Remote Build',
      directory: '/remote/repo',
      target: remoteTarget,
    });
    expect(cardRes.status).toBe(201);

    await Effect.runPromise(
      gw.eventBus.publish({
        type: 'yuri:host-event',
        targetHostId: 'host_mac',
        properties: {
          ...remoteTarget,
          generation: 'gen_1',
          directory: '/remote/repo',
          payload: {
            type: 'session.status',
            properties: { sessionID: 'ses_remote_watch_1', status: { type: 'idle' } },
          },
        },
        persist: false,
      }),
    );

    await vi.waitFor(async () => {
      const msgs = await req('GET', `/api/yuri/assistants/${id}/contact/messages`);
      expect(msgs.body.messages[0].parts[0].status).toBe('complete');
    });
  });

  it('Smart Summary & Session Title Refresh: /api/small-model/generate honors summaryCommitPrompt + default fallback, and manual titleRefresh updates session title via server.ts wiring', async () => {
    const completeCalls: Array<Record<string, unknown>> = [];
    const { gw, workspaceDir, req } = await bootHarnessGateway(
      async () => ({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      }),
      {
        runtimeOptions: {
          turnExecutor: async () => ({ text: 'Done implementing dark mode toggle.' }),
        },
        llmDelegate: {
          catalog: async () => ({
            connected: ['openai'],
            providers: [{ id: 'openai', name: 'OpenAI' }],
            models: [{ providerID: 'openai', modelID: 'gpt-5-mini', id: 'gpt-5-mini', acceptsImages: true }],
          }),
          complete: async (body: Record<string, unknown>) => {
            completeCalls.push(body);
            const msgs = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: string }>) : [];
            const sys = msgs.find((m) => m.role === 'system')?.content ?? '';
            const content = sys.includes('CUSTOM_COMMIT_SYSTEM')
              ? 'feat: add dark mode toggle'
              : 'Dark Mode Toggle Implementation';
            return {
              id: 'cmpl_smart_1',
              object: 'chat.completion',
              choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
            };
          },
          createChatCompletion: async () => ({
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          }),
          stop: async () => {},
        },
      },
    );

    // Configure custom commit & session-title prompts WITHOUT explicit summaryProviderID/summaryModelID (must fall back to connected/default model!)
    await req('PUT', '/api/config/settings', {
      summaryCommitPrompt: 'CUSTOM_COMMIT_SYSTEM: return conventional commit',
      summarySessionTitlePrompt: 'CUSTOM_TITLE_SYSTEM: return short title',
    });

    // 1. /api/small-model/generate with purpose=commit honors summaryCommitPrompt + default fallback + returns providerID & modelID
    const genRes = await req('POST', '/api/small-model/generate', {
      purpose: 'commit',
      prompt: 'diff --git a/theme.ts b/theme.ts\n+darkMode = true',
    });
    expect(genRes.status).toBe(200);
    expect(genRes.body.text).toBe('feat: add dark mode toggle');
    expect(genRes.body.providerID).toBe('openai');
    expect(genRes.body.modelID).toBe('gpt-5-mini');

    // 2. Create a real built-in session, prompt it, and trigger manual Smart Title Refresh via PUT /api/yuri/sessions/:id/metadata
    const createdSess = await req('POST', '/api/session', {
      location: { directory: workspaceDir },
      title: 'New Session',
    });
    const sessionID = (createdSess.body.data?.id ?? createdSess.body.id) as string;
    expect(sessionID).toBeTruthy();

    await req('POST', `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      text: 'Help me implement a dark mode toggle in the settings page',
    });

    const metaRes = await req('PUT', `/api/yuri/sessions/${encodeURIComponent(sessionID)}/metadata`, {
      patch: { yuri: { titleRefresh: { requestedAt: Date.now() } } },
    });
    expect(metaRes.status).toBe(200);

    await gw.sessions.metadata.titles.whenIdle();

    await vi.waitFor(async () => {
      const updated = await req('GET', `/api/session/${encodeURIComponent(sessionID)}`);
      const title = updated.body.data?.title ?? updated.body.title;
      expect(title).toBe('Dark Mode Toggle Implementation');
    });

    // Verify summarySessionTitlePrompt reached the LLM
    const titleCall = completeCalls.find((c) => JSON.stringify(c.messages).includes('CUSTOM_TITLE_SYSTEM'));
    expect(titleCall).toBeDefined();
  });

  it('P0-1 full-stack: assistant loads the shared Yuri skill and executes the bound project helper from its tool result', async () => {
    const { exec } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execAsync = promisify(exec);

    const e2eRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-skill-e2e-'));
    const e2eWorkspace = path.join(e2eRoot, 'workspace');
    fs.mkdirSync(e2eWorkspace, { recursive: true });

    let skillOutput = '';
    const gw = await startGatewayServer({
      listen: true,
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(e2eRoot, 'data'),
      opencodeWorkspaceDir: e2eWorkspace,
      runtime: 'test',
      opencodeMode: 'builtin',
      opencodeBuiltinEnabled: true,
      messageQueueDispatchIntervalMs: 0,
      attachSignals: false,
      exitOnShutdown: false,
      llmDelegate: {
        catalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-5', name: 'GPT-5', providerName: 'OpenAI' }],
          connected: ['openai'],
          providers: [{ id: 'openai', name: 'OpenAI' }],
        }),
        complete: async () => ({
          id: 'cmpl_e2e',
          object: 'chat.completion',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        }),
        createChatCompletion: async (input) => {
          const loaded = input.messages.find((m) => m.role === 'tool' && m.name === 'skill');
          if (!loaded) {
            expect(input.tools?.find((tool) => (tool.function as { name: string }).name === 'skill')).toBeDefined();
            expect(String(input.messages.find((m) => m.role === 'system')?.content)).not.toContain('projects.mjs');
            return { choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [
              { id: 'call_yuri_skill', type: 'function', function: { name: 'skill', arguments: '{"id":"yuri"}' } },
            ] } }] };
          }
          skillOutput = (JSON.parse(String(loaded.content)) as { content: string }).content;
          return {
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'bound-ok' } }],
          };
        },
        stop: async () => {},
      },
    });
    try {
      const port = gw.getPort();
      expect(typeof port).toBe('number');
      expect(port).toBeGreaterThan(0);

      const createRes = await fetch(`http://127.0.0.1:${port}/api/yuri/assistants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'SkillBound', providerID: 'openai', modelID: 'gpt-5' }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id?: string; assistant?: { id?: string } };
      const assistantID = created.assistant?.id ?? created.id ?? '';
      expect(assistantID).toBeTruthy();

      const sendRes = await fetch(`http://127.0.0.1:${port}/api/yuri/assistants/${encodeURIComponent(assistantID)}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'check bound skill' }] }),
      });
      expect(sendRes.status).toBe(202);

      await vi.waitFor(() => {
        expect(skillOutput).toContain('<skill_content name="yuri">');
      }, { timeout: 5_000 });

      expect(skillOutput).toContain('references/scheduled-tasks.md');
      // Extract the exact bound describe command returned by the skill tool.
      const match = skillOutput.match(/ELECTRON_RUN_AS_NODE=1 [^\n]+projects\.mjs' '[^']+' 'describe'/);
      expect(match?.[0]).toBeTruthy();

      const { stdout } = await execAsync(match![0], { timeout: 10_000 });
      const described = JSON.parse(stdout) as { supported?: boolean; lifecycleSupported?: boolean };
      expect(described.supported).toBe(true);
      expect(described.lifecycleSupported).toBe(true);

      // Exercise add -> update (projectId + addPath/removePath) -> remove & distinct zero-path workspaces over real HTTP
      const cmdPrefix = match![0].replace(/'describe'$/, '');
      const extraDirA = path.join(e2eRoot, 'extra-a');
      const extraDirB = path.join(e2eRoot, 'extra-b');
      fs.mkdirSync(extraDirA, { recursive: true });
      fs.mkdirSync(extraDirB, { recursive: true });

      const runOp = async (op: string, payload?: Record<string, unknown>) => {
        const cmd = `${cmdPrefix}'${op}'`;
        const fullCmd = payload ? `printf '%s' '${JSON.stringify(payload)}' | ${cmd}` : cmd;
        const { stdout: out } = await execAsync(fullCmd, { timeout: 10_000 });
        return JSON.parse(out) as Record<string, unknown>;
      };

      const addEmpty1 = (await runOp('add', { paths: [], label: 'Empty One' })) as {
        created?: boolean;
        project?: { id: string; path: string };
      };
      const addEmpty2 = (await runOp('add', { paths: [], label: 'Empty Two' })) as {
        created?: boolean;
        project?: { id: string; path: string };
      };
      expect(addEmpty1.created).toBe(true);
      expect(addEmpty2.created).toBe(true);
      expect(addEmpty1.project?.id).not.toBe(addEmpty2.project?.id);

      const projectId = addEmpty1.project!.id;
      const addedA = (await runOp('update', { projectId, addPath: extraDirA })) as {
        project?: { id: string; path: string; paths?: string[] };
      };
      expect(addedA.project?.paths).toContain(extraDirA);

      const addedB = (await runOp('update', { projectId, addPath: extraDirB })) as {
        project?: { id: string; path: string; paths?: string[] };
      };
      expect(addedB.project?.paths).toEqual([extraDirA, extraDirB]);

      const removedA = (await runOp('update', { projectId, removePath: extraDirA })) as {
        project?: { id: string; path: string; paths?: string[] };
      };
      expect(removedA.project?.path).toBe(extraDirB);
      expect(removedA.project?.paths).toEqual([extraDirB]);

      const removed = (await runOp('remove', { projectId })) as { removed?: boolean };
      expect(removed.removed).toBe(true);
    } finally {
      await gw.stop();
      fs.rmSync(e2eRoot, { recursive: true, force: true });
    }
  }, 15_000);
});
