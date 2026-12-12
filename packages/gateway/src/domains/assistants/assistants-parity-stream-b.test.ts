import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig, GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { SqliteManager, SqliteManagerLive, type SqliteManagerService } from '../../core/sqlite.ts';
import { contactLlmWindow, type ContactDb } from './contact-store.ts';
import type { CreateChatCompletionFn } from './harness-types.ts';
import { AssistantsPorts, type AssistantsPortsData } from './ports.ts';
import { AssistantsService, AssistantsServiceLive } from './service.ts';

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createTestHarness(ports: AssistantsPortsData) {
  const dataDir = makeTempDir('yuri-stream-b-data-');
  const workspaceDir = makeTempDir('yuri-stream-b-ws-');
  const config = buildGatewayConfig({ dataDir, opencodeWorkspaceDir: workspaceDir });
  const scope = Effect.runSync(Scope.make());

  const configLayer = Layer.succeed(GatewayConfig, config);
  const sqliteLayer = SqliteManagerLive.pipe(Layer.provide(configLayer));
  const busLayer = CanonicalEventBusLive.pipe(Layer.provide(Layer.merge(configLayer, sqliteLayer)));
  const baseLayer = Layer.mergeAll(configLayer, sqliteLayer, busLayer);
  const assistantsLayer = AssistantsServiceLive.pipe(
    Layer.provide(Layer.merge(baseLayer, Layer.succeed(AssistantsPorts, ports))),
  );
  const fullLayer = Layer.merge(baseLayer, assistantsLayer);

  const ctx = await Effect.runPromise(
    Layer.buildWithScope(fullLayer, scope).pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* () {
          const sqlite = services.mapUnsafe.get(SqliteManager.key) as SqliteManagerService;
          const db = yield* sqlite.open(config.assistantsDbPath);
          return {
            assistants: services.mapUnsafe.get(AssistantsService.key) as any,
            bus: services.mapUnsafe.get(CanonicalEventBus.key) as any,
            sqlite,
            db,
            workspaceDir,
            dataDir,
          };
        }),
      ),
    ),
  );

  return {
    ...ctx,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, { _tag: 'Success', value: undefined } as any));
    },
  };
}

const unwrapToolContent = (raw: string | undefined): string => {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as { content?: unknown };
    if (typeof parsed?.content === 'string') return parsed.content;
  } catch {
    // raw text
  }
  return raw;
};

/**
 * Strict `@opencode/client` v2 mock:
 * - NO `session.messages` method (proves production code never calls it)
 * - `message.list({ sessionID, limit, order, cursor }, requestOptions)` returns `{ data: SessionMessageInfo[], cursor: { next } }`
 * - `session.active(requestOptions)` asserts <= 1 argument and returns plain object `Record<SessionID, { type: 'running' }>`
 */
function makeStrictV2Client(opts: {
  sessions?: Record<string, Record<string, unknown>>;
  messagesBySession?: Record<string, { pages: Array<{ data: Array<Record<string, unknown>>; nextCursor?: string | null }> }>;
  activeMap?: Record<string, { type: 'running' }>;
  onPrompt?: (input: Record<string, unknown>) => Promise<unknown>;
  onCreate?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
}) {
  const sessions = new Map<string, Record<string, unknown>>(Object.entries(opts.sessions ?? {}));
  const messageListCalls: Array<{ input: Record<string, unknown>; requestOptions: unknown }> = [];
  const sessionActiveCalls: Array<unknown[]> = [];
  const createCalls: Array<Record<string, unknown>> = [];
  const promptCalls: Array<Record<string, unknown>> = [];

  const api = {
    message: {
      list: vi.fn(async (input: Record<string, unknown>, requestOptions?: unknown) => {
        messageListCalls.push({ input, requestOptions });
        const entry = opts.messagesBySession?.[String(input.sessionID)];
        if (!entry) return { data: [], cursor: { next: null } };
        const pageIndex = input.cursor ? 1 : 0;
        const page = entry.pages[pageIndex] ?? { data: [], nextCursor: null };
        return {
          data: page.data,
          cursor: { next: page.nextCursor ?? null },
        };
      }),
    },
    session: {
      // Explicitly NO `messages` property!
      get: vi.fn(async (input: { sessionID: string }) => {
        const s = sessions.get(input.sessionID);
        if (!s) return { error: { name: 'NotFoundError', status: 404 } };
        return s;
      }),
      active: vi.fn(async (...args: unknown[]) => {
        sessionActiveCalls.push(args);
        if (args.length > 1) {
          throw new Error(`Strict v2 session.active expects at most 1 arg (requestOptions), got ${args.length}`);
        }
        return opts.activeMap ?? {};
      }),
      create: vi.fn(async (input: Record<string, unknown>) => {
        createCalls.push(input);
        if (opts.onCreate) {
          const created = await opts.onCreate(input);
          if (typeof created.id === 'string') sessions.set(created.id, created);
          return created;
        }
        const id = `ses_created_${createCalls.length}`;
        const created = {
          id,
          title: input.title ?? id,
          location: input.location ?? { directory: '/tmp' },
        };
        sessions.set(id, created);
        return created;
      }),
      prompt: vi.fn(async (input: Record<string, unknown>) => {
        promptCalls.push(input);
        if (opts.onPrompt) return opts.onPrompt(input);
        return { id: input.id ?? 'msg_ok' };
      }),
      list: vi.fn(async () => ({ data: [...sessions.values()] })),
      remove: vi.fn(async () => undefined),
    },
  };

  return { api, messageListCalls, sessionActiveCalls, createCalls, promptCalls };
}

describe('Stream B: Gateway Assistants Parity Fixes', () => {
  it('[P0-2] read_session, watch_session, and assign_session lookupMessage work against strict @opencode/client v2 (no session.messages, 1-arg session.active map)', async () => {
    const projectDir = makeTempDir('yuri-v2-proj-');
    let promptAttempt = 0;
    const v2 = makeStrictV2Client({
      sessions: {
        ses_v2_read: {
          id: 'ses_v2_read',
          title: 'V2 Session',
          location: { directory: projectDir },
        },
        ses_v2_watch: {
          id: 'ses_v2_watch',
          title: 'Active Worker',
          location: { directory: projectDir },
        },
        ses_v2_assign: {
          id: 'ses_v2_assign',
          title: 'Idempotent Worker',
          location: { directory: projectDir },
        },
      },
      messagesBySession: {
        ses_v2_read: {
          pages: [
            {
              // v2 `order: 'desc'` returns newest-first!
              data: [
                {
                  id: 'm_asst_2',
                  type: 'assistant',
                  time: { created: 200, completed: 250 },
                  content: [{ type: 'text', text: 'Second reply from v2' }],
                },
                {
                  id: 'm_user_1',
                  type: 'user',
                  time: { created: 100 },
                  text: 'First prompt from v2',
                },
              ],
              nextCursor: 'cur_older_page',
            },
            {
              data: [
                {
                  id: 'm_user_0',
                  type: 'user',
                  time: { created: 50 },
                  text: 'Older history prompt',
                },
              ],
              nextCursor: null,
            },
          ],
        },
        ses_v2_watch: {
          pages: [
            {
              data: [
                {
                  id: 'm_prev_done',
                  type: 'assistant',
                  time: { created: 100, completed: 120 },
                  content: [{ type: 'text', text: 'Previous turn finished' }],
                },
              ],
              nextCursor: null,
            },
          ],
        },
        ses_v2_assign: {
          pages: [
            {
              data: [
                {
                  id: 'msg_assign_fixed_1',
                  type: 'user',
                  time: { created: 300 },
                  text: 'Run tests',
                },
              ],
              nextCursor: null,
            },
          ],
        },
      },
      // Plain object Record<SessionID, { type: 'running' }> (NOT array!)
      activeMap: {
        ses_v2_watch: { type: 'running' },
      },
      onPrompt: async (input) => {
        promptAttempt += 1;
        // Simulate ambiguous 500 error even though server already admitted the message
        if (input.sessionID === 'ses_v2_assign') {
          throw Object.assign(new Error('502 Bad Gateway'), { status: 502 });
        }
        return { id: input.id };
      },
    });

    const toolOutputs: Record<string, string> = {};
    let turnStep = 0;
    const createChatCompletion: CreateChatCompletionFn = async (input) => {
      turnStep += 1;
      for (const m of input.messages) {
        if (m.role === 'tool' && typeof m.name === 'string') {
          toolOutputs[`${m.name}:${m.tool_call_id}`] = String(m.content ?? '');
        }
      }
      if (turnStep === 1) {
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
                    id: 'call_read_1',
                    type: 'function',
                    function: { name: 'read_session', arguments: JSON.stringify({ sessionID: 'ses_v2_read', limit: 2 }) },
                  },
                ],
              },
            },
          ],
        };
      }
      if (turnStep === 2) {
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
                    id: 'call_read_2',
                    type: 'function',
                    function: {
                      name: 'read_session',
                      arguments: JSON.stringify({ sessionID: 'ses_v2_read', limit: 2, before: 'cur_older_page' }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      if (turnStep === 3) {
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
                    id: 'call_watch_1',
                    type: 'function',
                    function: { name: 'watch_session', arguments: JSON.stringify({ sessionID: 'ses_v2_watch' }) },
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Checked and watching.' } }],
      };
    };

    const h = await createTestHarness({
      createChatCompletion,
      openCodeClient: () => v2.api,
      listProjects: async () => [{ id: 'p1', path: projectDir, label: 'V2 Repo' }],
      loadModels: async () => ({
        connected: ['openai'],
        providers: [{ id: 'openai', name: 'OpenAI' }],
        models: [{ providerID: 'openai', modelID: 'gpt-5', name: 'GPT-5', acceptsImages: true }],
        catalogAvailable: true,
      }),
    });

    try {
      const created = h.assistants.createAssistant({ name: 'V2 Bot', providerID: 'openai', modelID: 'gpt-5' });
      await h.assistants.send(created.id, { messageID: 'm_v2_1', text: 'Read ses_v2_read and watch ses_v2_watch' });
      await h.assistants.whenSettled(created.id);

      // 1. Verify read_session page 1 used `message.list` with `order: 'desc'` and reversed to oldest->newest
      expect(v2.messageListCalls[0]!.input).toEqual({ sessionID: 'ses_v2_read', limit: 2, order: 'desc' });
      const read1Raw = unwrapToolContent(toolOutputs['read_session:call_read_1']);
      expect(read1Raw).toContain('First prompt from v2');
      expect(read1Raw).toContain('Second reply from v2');
      expect(read1Raw.indexOf('First prompt from v2')).toBeLessThan(read1Raw.indexOf('Second reply from v2'));
      expect(read1Raw).toContain('"nextCursor":"cur_older_page"');
      expect(read1Raw).toContain('"partial":true');

      // 2. Verify read_session page 2 mapped `before` -> `cursor` without `order`
      expect(v2.messageListCalls[1]!.input).toEqual({ sessionID: 'ses_v2_read', limit: 2, cursor: 'cur_older_page' });
      const read2Raw = unwrapToolContent(toolOutputs['read_session:call_read_2']);
      expect(read2Raw).toContain('Older history prompt');
      expect(read2Raw).toContain('"nextCursor":null');

      // 3. Verify watch_session called 1-arg session.active and detected running session from plain object map
      expect(v2.sessionActiveCalls).toHaveLength(1);
      expect(v2.sessionActiveCalls[0]!.length).toBeLessThanOrEqual(1);
      expect(unwrapToolContent(toolOutputs['watch_session:call_watch_1'])).toContain('"status":"busy"');

      // 4. Verify assign_session ambiguous prompt recovery uses `message.list` (lookupMessage)
      const h2 = await createTestHarness({
        createChatCompletion: (() => {
          let step = 0;
          return async (input) => {
            step += 1;
            if (step === 1) {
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
                              sessionID: 'ses_v2_assign',
                              prompt: 'Run tests',
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              };
            }
            const assignMsg = input.messages.find((m) => m.role === 'tool' && m.name === 'assign_session');
            toolOutputs['assign_session'] = String(assignMsg?.content ?? '');
            return {
              choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Assigned.' } }],
            };
          };
        })(),
        openCodeClient: () => v2.api,
        listProjects: async () => [{ id: 'p1', path: projectDir, label: 'V2 Repo' }],
        loadModels: async () => ({
          connected: ['openai'],
          providers: [{ id: 'openai', name: 'OpenAI' }],
          models: [{ providerID: 'openai', modelID: 'gpt-5', name: 'GPT-5', acceptsImages: true }],
          catalogAvailable: true,
        }),
      });
      try {
        const bot2 = h2.assistants.createAssistant({ name: 'Assign Bot', providerID: 'openai', modelID: 'gpt-5' });
        await h2.assistants.send(bot2.id, { messageID: 'm_assign_turn', text: 'Continue ses_v2_assign' });
        await h2.assistants.whenSettled(bot2.id);
        expect(promptAttempt).toBe(1);
        // Verify lookupMessage invoked `api.message.list` for ses_v2_assign instead of crashing on missing `session.messages`
        expect(v2.messageListCalls.some((c) => c.input.sessionID === 'ses_v2_assign')).toBe(true);
      } finally {
        await h2.close();
      }
    } finally {
      await h.close();
    }
  });

  it('[P0-2 & P2-1] remote watch reconciler & settlement fiber use strict v2 message.list + type=assistant and produce resume_ / scheduled_ turnID prefixes', async () => {
    const remoteTarget = { hubId: 'hub_1', hostId: 'host_mac', instanceId: 'inst_mac_1' };
    const remoteV2 = makeStrictV2Client({
      sessions: {
        ses_remote_1: { id: 'ses_remote_1', title: 'Remote Task', location: { directory: '/remote/repo' } },
      },
      messagesBySession: {
        ses_remote_1: {
          pages: [
            {
              data: [
                {
                  id: 'm_rem_asst_1',
                  type: 'assistant',
                  time: { created: 500, completed: 550 },
                  content: [{ type: 'text', text: 'Remote v2 build succeeded cleanly.' }],
                },
              ],
              nextCursor: null,
            },
          ],
        },
      },
    });

    const seenUserPrompts: string[] = [];
    const createChatCompletion: CreateChatCompletionFn = async (input) => {
      const lastUser = [...input.messages].reverse().find((m) => m.role === 'user');
      if (lastUser) seenUserPrompts.push(String(lastUser.content ?? ''));
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '远程任务已完成。' } }],
      };
    };

    const h = await createTestHarness({
      createChatCompletion,
      acquireExecution: async () => ({
        api: remoteV2.api,
        release: vi.fn(),
      }),
    });

    try {
      const bot = h.assistants.createAssistant({ name: 'Remote Watch Bot', providerID: 'openai', modelID: 'gpt-5' });
      // Register remote session watch via contact card
      await h.assistants.appendContactCard(bot.id, {
        cardType: 'session',
        sessionID: 'ses_remote_1',
        title: 'Remote Task',
        directory: '/remote/repo',
        target: remoteTarget,
      });

      // Trigger remote watch reconciler via yuri:host-status
      await Effect.runPromise(
        h.bus.publish({
          type: 'yuri:host-status',
          properties: { hostId: 'host_mac', host: { id: 'host_mac', connected: true } },
          persist: false,
        }),
      );

      // Wait for reconciler -> host-event -> watch settlement -> resume turn
      await vi.waitFor(
        () => {
          const msgs = h.assistants.contactMessages(bot.id, {}).messages as Array<Record<string, unknown>>;
          const resumeMsg = msgs.find(
            (m) => m.role === 'assistant' && typeof m.turnID === 'string' && (m.turnID as string).startsWith(`resume_${bot.id}_`),
          );
          expect(resumeMsg).toBeDefined();
        },
        { timeout: 5_000 },
      );

      // Verify remote v2 message.list was used and worker text reached the resume turn
      expect(remoteV2.messageListCalls.some((c) => c.input.sessionID === 'ses_remote_1')).toBe(true);
      expect(seenUserPrompts.some((p) => p.includes('Remote v2 build succeeded cleanly.'))).toBe(true);

      // Verify scheduled task result review turn uses `scheduled_${assistantID}_${run.id}`
      h.assistants.linkScheduledTask(bot.id, 'prj_1', 'task_1');
      await h.assistants.reportScheduledTaskResult({
        id: 'run_42',
        projectId: 'prj_1',
        taskId: 'task_1',
        taskName: 'Nightly Check',
        status: 'error',
        error: 'CI failed',
        prompt: 'Check CI',
        sessionId: 'ses_sched_1',
      });
      await h.assistants.whenSettled(bot.id);

      const allMessages = h.assistants.contactMessages(bot.id, {}).messages as Array<Record<string, unknown>>;
      const resumeRow = allMessages.find(
        (m) => m.role === 'assistant' && typeof m.turnID === 'string' && (m.turnID as string).startsWith(`resume_${bot.id}_`),
      );
      const schedRow = allMessages.find((m) => m.role === 'assistant' && m.turnID === `scheduled_${bot.id}_run_42`);
      expect(resumeRow).toBeDefined();
      expect(schedRow).toBeDefined();

      // Verify contactLlmWindow recognizes both prefixes as background notifications!
      const llmWin = contactLlmWindow(h.db as unknown as ContactDb, bot.id, {});
      expect(llmWin.items.some((item: any) => String(item.content).includes('[Yuri background notification: assigned-session result;'))).toBe(true);
      expect(llmWin.items.some((item: any) => String(item.content).includes('[Yuri background notification: scheduled-task result;'))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('[P0-1] resolveCustomizationSkill resolves dynamically per assistant and degrades gracefully on error', async () => {
    const skillResults: string[] = [];
    const createChatCompletion: CreateChatCompletionFn = async (input) => {
      const loaded = input.messages.find((m) => m.role === 'tool' && m.name === 'skill');
      if (!loaded) return {
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [
          { id: 'call_yuri_skill', type: 'function', function: { name: 'skill', arguments: '{"id":"yuri"}' } },
        ] } }],
      };
      skillResults.push((JSON.parse(String(loaded.content)) as { content: string }).content);
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      };
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resolveCustomizationSkill = vi.fn(async (assistantID: string) => ({
      file: `/skills/${assistantID}/SKILL.md`,
      projectsCommand: `yuri-projects-${assistantID}`,
    }));

    const h = await createTestHarness({
      createChatCompletion,
      resolveCustomizationSkill,
      customizationSkill: {
        file: '/skills/fallback/SKILL.md',
        projectsCommand: 'yuri-projects-fallback',
      },
    });

    try {
      const botA = h.assistants.createAssistant({
        name: 'Dynamic Bot',
        providerID: 'openai',
        modelID: 'gpt-5',
        workspacePath: h.workspaceDir,
      });
      await h.assistants.send(botA.id, { messageID: 'm_dyn_1', text: 'hello' });
      await h.assistants.whenSettled(botA.id);

      expect(resolveCustomizationSkill).toHaveBeenCalledWith(botA.id);
      expect(skillResults[0]).toContain(`Base directory: "/skills/${botA.id}"`);
      expect(skillResults[0]).toContain(`yuri-projects-${botA.id}`);

      // Now make resolver throw and ensure graceful fallback without crashing the turn
      resolveCustomizationSkill.mockRejectedValueOnce(new Error('transient skill read error'));
      await h.assistants.send(botA.id, { messageID: 'm_dyn_2', text: 'hello again' });
      await h.assistants.whenSettled(botA.id);

      expect(warnSpy).toHaveBeenCalledWith(
        '[assistants] resolveCustomizationSkill failed; degrading gracefully:',
        'transient skill read error',
      );
      expect(skillResults[1]).toContain('Base directory: "/skills/fallback"');
      expect(skillResults[1]).toContain('yuri-projects-fallback');
    } finally {
      warnSpy.mockRestore();
      await h.close();
    }
  });

  it('[P1-1] list_models forwards directory to loadModels and includes local modelPreferences (never for remote targets)', async () => {
    const loadModelsCalls: Array<Record<string, unknown>> = [];
    const readModelPreferences = vi.fn(async () => ({
      defaultModel: { providerID: 'openai', modelID: 'gpt-5' },
      defaultVariant: 'high',
      favoriteModels: [{ providerID: 'openai', modelID: 'gpt-5', variant: 'high' }],
      recentModels: [{ providerID: 'anthropic', modelID: 'claude-sonnet-4' }],
    }));

    const toolResults: Record<string, string> = {};
    let step = 0;
    const createChatCompletion: CreateChatCompletionFn = async (input) => {
      step += 1;
      for (const m of input.messages) {
        if (m.role === 'tool' && m.name === 'list_models') {
          toolResults[String(m.tool_call_id)] = String(m.content ?? '');
        }
      }
      if (step === 1) {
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
                    id: 'call_local_models',
                    type: 'function',
                    function: { name: 'list_models', arguments: JSON.stringify({ directory: '/workspace/local-app' }) },
                  },
                ],
              },
            },
          ],
        };
      }
      if (step === 2) {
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
                    id: 'call_remote_models',
                    type: 'function',
                    function: {
                      name: 'list_models',
                      arguments: JSON.stringify({
                        target: { hubId: 'hub_1', hostId: 'host_2', instanceId: 'inst_2' },
                        directory: '/remote/app',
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
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Listed models.' } }],
      };
    };

    const h = await createTestHarness({
      createChatCompletion,
      readModelPreferences,
      loadModels: async (input) => {
        loadModelsCalls.push({ ...(input ?? {}) });
        return {
          connected: ['openai', 'anthropic'],
          providers: [
            { id: 'openai', name: 'OpenAI' },
            { id: 'anthropic', name: 'Anthropic' },
          ],
          models: [
            { providerID: 'openai', modelID: 'gpt-5', name: 'GPT-5', acceptsImages: true },
            { providerID: 'anthropic', modelID: 'claude-sonnet-4', name: 'Claude Sonnet 4', acceptsImages: true },
          ],
          catalogAvailable: true,
        };
      },
    });

    try {
      const bot = h.assistants.createAssistant({ name: 'Model Bot', providerID: 'openai', modelID: 'gpt-5' });
      await h.assistants.send(bot.id, { messageID: 'm_models_1', text: 'list models local and remote' });
      await h.assistants.whenSettled(bot.id);

      expect(loadModelsCalls).toHaveLength(2);
      expect(loadModelsCalls[0]).toMatchObject({ target: undefined, directory: '/workspace/local-app' });
      expect(loadModelsCalls[1]).toMatchObject({
        target: { hubId: 'hub_1', hostId: 'host_2', instanceId: 'inst_2' },
        directory: '/remote/app',
      });
      // Local call reads preferences once; remote call MUST NOT read local preferences
      expect(readModelPreferences).toHaveBeenCalledTimes(1);

      const localOut = unwrapToolContent(toolResults['call_local_models']);
      expect(localOut).toContain('Favorite models (saved order):');
      expect(localOut).toContain('Recent models (most recent first):');
      expect(localOut).toContain('Default model:');
      expect(localOut).toContain('defaultVariant="high"');

      const remoteOut = unwrapToolContent(toolResults['call_remote_models']);
      expect(remoteOut).toContain('Model preferences unavailable for matching this turn');
      expect(remoteOut).not.toContain('Favorite models (saved order):');
    } finally {
      await h.close();
    }
  });

  it('[P1-2] list_scheduled_tasks preserves task state and supports includeRuns/listRuns (including partial runsError)', async () => {
    const projectDir = makeTempDir('yuri-sched-state-');
    const listRunsCalls: Array<Record<string, unknown>> = [];
    const listRuns = vi.fn(async (opts?: Record<string, unknown>) => {
      listRunsCalls.push(opts ?? {});
      return [
        {
          id: 'run_fail_1',
          projectId: 'p1',
          taskId: 't_daily',
          taskName: 'Daily Build',
          status: 'error',
          trigger: 'schedule',
          startedAt: 1_700_000_000_000,
          finishedAt: 1_700_000_010_000,
          sessionId: 'ses_run_1',
          error: 'Exit code 1: unit test failed',
        },
      ];
    });

    const toolOutputs: Record<string, string> = {};
    let step = 0;
    const createChatCompletion: CreateChatCompletionFn = async (input) => {
      step += 1;
      for (const m of input.messages) {
        if (m.role === 'tool' && m.name === 'list_scheduled_tasks') {
          toolOutputs[String(m.tool_call_id)] = String(m.content ?? '');
        }
      }
      if (step === 1) {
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
                    id: 'call_sched_default',
                    type: 'function',
                    function: { name: 'list_scheduled_tasks', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        };
      }
      if (step === 2) {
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
                    id: 'call_sched_runs',
                    type: 'function',
                    function: {
                      name: 'list_scheduled_tasks',
                      arguments: JSON.stringify({ includeRuns: true, taskId: 't_daily', runsLimit: 5 }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      if (step === 3) {
        listRuns.mockRejectedValueOnce(new Error('runs table unavailable'));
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
                    id: 'call_sched_runs_err',
                    type: 'function',
                    function: {
                      name: 'list_scheduled_tasks',
                      arguments: JSON.stringify({ includeRuns: true }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Daily Build failed.' } }],
      };
    };

    const h = await createTestHarness({
      createChatCompletion,
      listProjects: async () => [{ id: 'p1', path: projectDir, label: 'Build Repo' }],
      scheduledTasks: {
        list: async (projectId?: string) => projectId !== 'p1' ? [] : [
          {
            id: 't_daily',
            name: 'Daily Build',
            enabled: true,
            schedule: { kind: 'daily', times: ['09:00'], timezone: 'Asia/Shanghai' },
            execution: { prompt: 'Run build', providerID: 'openai', modelID: 'gpt-5' },
            state: {
              createdAt: 1_699_000_000_000,
              updatedAt: 1_700_000_010_000,
              nextRunAt: 1_700_086_400_000,
              lastRunAt: 1_700_000_000_000,
              lastStatus: 'error',
              lastError: 'Exit code 1: unit test failed',
              lastSessionId: 'ses_run_1',
            },
          },
        ],
        listRuns,
      },
    });

    try {
      const bot = h.assistants.createAssistant({ name: 'Cron Inspector', providerID: 'openai', modelID: 'gpt-5' });
      await h.assistants.send(bot.id, { messageID: 'm_sched_state', text: '今天的定时任务有没有失败的？' });
      await h.assistants.whenSettled(bot.id);

      const defaultPayload = JSON.parse(unwrapToolContent(toolOutputs['call_sched_default']));
      expect(defaultPayload.tasks).toHaveLength(1);
      expect(defaultPayload.tasks[0].state).toEqual({
        nextRunAt: 1_700_086_400_000,
        lastRunAt: 1_700_000_000_000,
        lastStatus: 'error',
        lastError: 'Exit code 1: unit test failed',
        lastSessionId: 'ses_run_1',
      });
      expect(defaultPayload.recentRuns).toBeUndefined();

      const withRunsPayload = JSON.parse(unwrapToolContent(toolOutputs['call_sched_runs']));
      expect(listRunsCalls[0]).toEqual({ taskId: 't_daily', limit: 5 });
      expect(withRunsPayload.recentRuns).toEqual([
        {
          id: 'run_fail_1',
          projectId: 'p1',
          taskId: 't_daily',
          taskName: 'Daily Build',
          status: 'error',
          trigger: 'schedule',
          startedAt: 1_700_000_000_000,
          finishedAt: 1_700_000_010_000,
          sessionId: 'ses_run_1',
          error: 'Exit code 1: unit test failed',
        },
      ]);

      const errPayload = JSON.parse(unwrapToolContent(toolOutputs['call_sched_runs_err']));
      expect(errPayload.partial).toBe(true);
      expect(errPayload.runsError).toBe('runs table unavailable');
      expect(errPayload.recentRuns).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('[P1-3] projectWatches consumes settled local project sessions idempotently and runs continuous QA review turns', async () => {
    const projectDir = makeTempDir('yuri-pwatch-proj-');
    const canonicalDir = fs.realpathSync(projectDir);
    const v2 = makeStrictV2Client({
      sessions: {
        ses_user_coding_1: {
          id: 'ses_user_coding_1',
          title: 'Implement login',
          location: { directory: projectDir },
        },
      },
      messagesBySession: {
        ses_user_coding_1: {
          pages: [
            {
              data: [
                {
                  id: 'm_code_asst_1',
                  type: 'assistant',
                  time: { created: Date.now() + 5_000, completed: Date.now() + 6_000 },
                  content: [{ type: 'text', text: 'Implemented login endpoint and added tests.' }],
                },
                {
                  id: 'm_code_user_1',
                  type: 'user',
                  time: { created: Date.now() + 4_000 },
                  text: 'Implement login endpoint',
                },
              ],
              nextCursor: null,
            },
          ],
        },
      },
    });

    const reviewTurnPrompts: string[] = [];
    const offeredToolNamesPerReview: string[][] = [];
    let phase: 'configure' | 'review_source' | 'review_qa' = 'configure';
    const createChatCompletion: CreateChatCompletionFn = async (input) => {
      const toolNames = (input.tools ?? []).map((t: any) => t?.function?.name).filter(Boolean);
      const userPrompt = String([...input.messages].reverse().find((m) => m.role === 'user')?.content ?? '');
      if (phase === 'configure') {
        phase = 'review_source';
        const alreadyCalled = input.messages.some((m) => m.role === 'tool' && m.name === 'configure_project_session_watch');
        if (!alreadyCalled) {
          phase = 'configure';
          const loadCalled = input.messages.some((m) => m.role === 'tool' && m.name === 'load_tools');
          if (!loadCalled && !toolNames.includes('configure_project_session_watch')) {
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
                        id: 'c_load_sess',
                        type: 'function',
                        function: { name: 'load_tools', arguments: JSON.stringify({ group: 'yuri.sessions' }) },
                      },
                    ],
                  },
                },
              ],
            };
          }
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
                      id: 'c_cfg_pw',
                      type: 'function',
                      function: {
                        name: 'configure_project_session_watch',
                        arguments: JSON.stringify({
                          projectID: 'p_watch',
                          enabled: true,
                          instructions: 'Run QA checks after every coding turn.',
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
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '已开启项目持续验收。' } }],
        };
      }

      if (userPrompt.includes('[Internal project session review.')) {
        reviewTurnPrompts.push(userPrompt);
        offeredToolNamesPerReview.push(toolNames);
        if (userPrompt.includes('Stage: source;')) {
          const alreadyAssigned = input.messages.some((m) => m.role === 'tool' && m.name === 'assign_session');
          if (!alreadyAssigned) {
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
                        id: 'c_qa_assign',
                        type: 'function',
                        function: {
                          name: 'assign_session',
                          arguments: JSON.stringify({
                            prompt: 'Verify the login endpoint implementation.',
                            title: 'QA Login',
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
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '已派发 QA 验收。' } }],
          };
        }
        phase = 'review_qa';
        return {
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'QA 验收全部通过。' } }],
        };
      }
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
      };
    };

    const h = await createTestHarness({
      createChatCompletion,
      openCodeClient: () => v2.api,
      listProjects: async () => [{ id: 'p_watch', path: projectDir, label: 'Watched Repo' }],
      loadModels: async () => ({
        connected: ['openai'],
        providers: [{ id: 'openai', name: 'OpenAI' }],
        models: [{ providerID: 'openai', modelID: 'gpt-5', name: 'GPT-5', acceptsImages: true }],
        catalogAvailable: true,
      }),
    });

    try {
      const bot = h.assistants.createAssistant({ name: 'QA Bot', providerID: 'openai', modelID: 'gpt-5' });
      await h.assistants.send(bot.id, { messageID: 'm_cfg_1', text: '开启项目监控' });
      await h.assistants.whenSettled(bot.id);

      // Publish duplicate session.idle events for the same user coding turn -> must enqueue only once!
      const idleEvent = {
        type: 'session.idle',
        sessionId: 'ses_user_coding_1',
        directory: canonicalDir,
        properties: { sessionID: 'ses_user_coding_1' },
        persist: false,
      };
      await Effect.runPromise(h.bus.publish(idleEvent));
      await Effect.runPromise(h.bus.publish(idleEvent));

      // Wait for source stage review turn to run and dispatch QA worker session
      await vi.waitFor(
        () => {
          expect(reviewTurnPrompts.length).toBeGreaterThanOrEqual(1);
          expect(v2.createCalls.length).toBe(1);
        },
        { timeout: 5_000 },
      );
      await h.assistants.whenSettled(bot.id);

      // Verify projectReview tool surface only exposed read_session + assign_session (+ stay_silent)
      expect(offeredToolNamesPerReview[0]).toContain('read_session');
      expect(offeredToolNamesPerReview[0]).toContain('assign_session');
      expect(offeredToolNamesPerReview[0]).not.toContain('update_assistant_settings');

      // Verify idempotency: only 1 delivery row exists for (watch, ses_user_coding_1, m_code_user_1) and it is waiting on QA
      const deliveries = h.db
        .prepare('SELECT * FROM assistant_project_watch_delivery')
        .all() as Array<Record<string, unknown>>;
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.stage).toBe('qa');
      expect(deliveries[0]!.state).toBe('waiting');
      const qaSessionID = String(deliveries[0]!.session_id);
      expect(qaSessionID).toBe('ses_created_1');

      // Now settle the QA worker session -> should transition to stage=qa review turn!
      await Effect.runPromise(
        h.bus.publish({
          type: 'session.execution.succeeded',
          sessionId: qaSessionID,
          directory: canonicalDir,
          properties: { sessionID: qaSessionID },
          persist: false,
        }),
      );

      await vi.waitFor(
        () => {
          expect(reviewTurnPrompts.some((p) => p.includes('Stage: qa;'))).toBe(true);
        },
        { timeout: 5_000 },
      );
      await h.assistants.whenSettled(bot.id);

      // Verify turnID prefix is `project_watch_` and delivery finished cleanly as `done`
      const msgs = h.assistants.contactMessages(bot.id, {}).messages as Array<Record<string, unknown>>;
      expect(msgs.some((m) => typeof m.turnID === 'string' && (m.turnID as string).startsWith('project_watch_'))).toBe(true);
      const afterDeliveries = h.db
        .prepare('SELECT state FROM assistant_project_watch_delivery')
        .all() as Array<{ state: string }>;
      expect(afterDeliveries[0]!.state).toBe('done');
    } finally {
      await h.close();
    }
  });

  it('[P1-4] list_projects performs live remote host discovery + dedup + partial failed reporting while static prompt stays saved-metadata-only', async () => {
    const localDir = makeTempDir('yuri-local-proj-');
    const targetMac = { hubId: 'hub_1', hostId: 'host_mac', instanceId: 'inst_mac_2' };
    const discoverRemoteProjects = vi.fn(async () => ({
      projects: [
        { id: 'rem_proj_1', path: '/Users/dev/yuri', label: 'Yuri Mac (Fresh)', target: targetMac, hostName: 'Mac Studio' },
        { id: 'rem_proj_2', path: '/Users/dev/api', label: 'API Service', target: targetMac, hostName: 'Mac Studio' },
      ],
      failed: [{ hubId: 'hub_1', hostId: 'host_linux', hostName: 'Linux Box', error: 'host_offline' }],
    }));

    let toolCallResult = '';
    let step = 0;
    const createChatCompletion: CreateChatCompletionFn = async (input) => {
      step += 1;
      // On turn 1 (ordinary turn without list_projects), discoverRemoteProjects MUST NOT have been called!
      if (step === 1) {
        expect(discoverRemoteProjects).not.toHaveBeenCalled();
        return {
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi!' } }],
        };
      }
      // On turn 2, call list_projects
      if (step === 2) {
        return {
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'c_list_proj', type: 'function', function: { name: 'list_projects', arguments: '{}' } }],
              },
            },
          ],
        };
      }
      const msg = input.messages.find((m) => m.role === 'tool' && m.name === 'list_projects');
      toolCallResult = unwrapToolContent(String(msg?.content ?? ''));
      return {
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Listed projects.' } }],
      };
    };

    const h = await createTestHarness({
      createChatCompletion,
      listProjects: async () => [
        { id: 'local_1', path: localDir, label: 'Local Repo' },
        // Stale saved remote metadata for the same (host_mac, /Users/dev/yuri) with older instanceId — must be deduped!
        {
          id: 'saved_rem_1',
          path: '/Users/dev/yuri/',
          label: 'Yuri Mac (Saved)',
          target: { hubId: 'hub_1', hostId: 'host_mac', instanceId: 'inst_mac_1' },
        },
      ],
      discoverRemoteProjects,
    });

    try {
      const bot = h.assistants.createAssistant({ name: 'Project Bot', providerID: 'openai', modelID: 'gpt-5' });

      // Turn 1: static prompt only -> zero remote discovery calls
      await h.assistants.send(bot.id, { messageID: 'm_proj_1', text: 'hello' });
      await h.assistants.whenSettled(bot.id);
      expect(discoverRemoteProjects).toHaveBeenCalledTimes(0);

      // Turn 2: explicit list_projects -> live discovery + dedup + partial failed reporting
      await h.assistants.send(bot.id, { messageID: 'm_proj_2', text: '找项目' });
      await h.assistants.whenSettled(bot.id);
      expect(discoverRemoteProjects).toHaveBeenCalledTimes(1);

      expect(toolCallResult).toContain('Local Repo');
      expect(toolCallResult).toContain('Yuri Mac (Fresh)');
      expect(toolCallResult).not.toContain('Yuri Mac (Saved)');
      expect(toolCallResult).toContain('API Service');
      expect(toolCallResult).toContain('"instanceId":"inst_mac_2"');
      expect(toolCallResult).toContain('Partial discovery; unavailable machines:');
      expect(toolCallResult).toContain('"hostId":"host_linux"');
      expect(toolCallResult).toContain('host_offline');
    } finally {
      await h.close();
    }
  });
});
