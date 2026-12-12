import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { GatewayRouter } from '../../core/router.ts';
import { createScriptGenerator, parseGeneratedTaskDraft } from './generate.ts';
import { registerScriptRoutes } from './routes.ts';

const projects = [
  { id: 'prj_yuri', name: 'yuri', path: '/repo/yuri' },
  { id: 'prj_docs', name: 'docs', path: '/repo/docs' },
];

describe('parseGeneratedTaskDraft', () => {
  it('parses fenced JSON, validates JS syntax, and normalizes schedule', () => {
    const raw = 'Here is your config:\n```json\n' + JSON.stringify({
      name: '每日巡检',
      projectId: 'prj_yuri',
      schedule: { kind: 'daily', times: ['18:00', '09:00', '09:00', 'bad'], timezone: 'Asia/Shanghai' },
      source: "const model = await yuri.models.match('auto deepseek flash');\nawait yuri.sessions.create({ project: 'prj_yuri', prompt: 'check', model, wait: true });",
    }) + '\n```\nDone!';

    const draft = parseGeneratedTaskDraft(raw, { projects, fallbackTimezone: 'UTC' });
    expect(draft).toEqual({
      name: '每日巡检',
      projectId: 'prj_yuri',
      schedule: { kind: 'daily', timezone: 'Asia/Shanghai', times: ['09:00', '18:00'] },
      source: "const model = await yuri.models.match('auto deepseek flash');\nawait yuri.sessions.create({ project: 'prj_yuri', prompt: 'check', model, wait: true });\n",
    });
  });

  it('rejects hallucinated projectIds, maps unique project names, and honors lockedProjectId', () => {
    const hallucinated = parseGeneratedTaskDraft(JSON.stringify({
      projectId: 'prj_fake',
      source: 'return 1;',
    }), { projects, fallbackTimezone: 'UTC' });
    expect(hallucinated?.projectId).toBeUndefined();

    const byName = parseGeneratedTaskDraft(JSON.stringify({
      projectId: 'yuri',
      source: 'return 1;',
    }), { projects, fallbackTimezone: 'UTC' });
    expect(byName?.projectId).toBe('prj_yuri');

    const locked = parseGeneratedTaskDraft(JSON.stringify({
      projectId: 'prj_docs',
      source: 'return 1;',
    }), { projects, fallbackTimezone: 'UTC', lockedProjectId: 'prj_yuri' });
    expect(locked?.projectId).toBe('prj_yuri');
  });

  it('rejects invalid JS syntax and strips malformed schedule without discarding valid source', () => {
    expect(parseGeneratedTaskDraft(JSON.stringify({ source: 'const x = ;' }), { projects, fallbackTimezone: 'UTC' })).toBeNull();
    const badSched = parseGeneratedTaskDraft(JSON.stringify({
      schedule: { kind: 'cron', cron: 'not a cron' },
      source: 'return await yuri.projects.list();',
    }), { projects, fallbackTimezone: 'UTC' });
    expect(badSched).toEqual({ source: 'return await yuri.projects.list();\n' });
  });
});

describe('createScriptGenerator & routes', () => {
  it('injects real projects, assistants, and model context into prompt and resolves draft', async () => {
    const complete = vi.fn(async (input: { model: string; messages: Array<{ role: string; content: string }> }) => {
      expect(input.model).toBe('openai/gpt-5');
      expect(input.messages[0]?.content).toContain('prj_yuri');
      expect(input.messages[0]?.content).toContain('研发助手');
      expect(input.messages[0]?.content).toContain('NEVER write `if (res.status');
      return {
        choices: [{
          message: {
            content: JSON.stringify({
              name: '早间巡检',
              projectId: 'prj_yuri',
              schedule: { kind: 'weekly', weekdays: [1, 3, 5], times: ['09:30'], timezone: 'Asia/Shanghai' },
              source: "const model = await yuri.models.match('auto deepseek flash');\nawait yuri.sessions.create({ project: 'prj_yuri', prompt: 'hi', model, wait: true });",
            }),
          },
        }],
      };
    });

    const generator = createScriptGenerator({
      complete,
      resolveModel: async () => ({ providerID: 'openai', modelID: 'gpt-5' }),
      listProjects: async () => projects,
      listAssistants: () => [{ id: 'ast_1', name: '研发助手' }],
      readModelContext: async () => ({ defaultModel: 'openai/gpt-5', favoriteModels: ['openai/gpt-5'] }),
    });

    const router = new GatewayRouter();
    registerScriptRoutes(router, {
      runner: () => null,
      generator: () => generator,
      scheduledTasks: { getRun: () => null, cancelRun: () => false },
    });

    const dispatch = (req: Request) => Effect.runPromise(router.handle(req));
    const preview = await dispatch(new Request('http://localhost/api/yuri/scripts/generation-model'));
    expect(await preview?.json()).toEqual({ model: { providerID: 'openai', modelID: 'gpt-5' } });
    expect(complete).not.toHaveBeenCalled();

    const res = await dispatch(new Request('http://localhost/api/yuri/scripts/generate?wait=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '每周一三五早上9点半检查 yuri', timezone: 'Asia/Shanghai', locale: 'zh-CN' }),
    }));
    expect(res?.status).toBe(200);
    const body = await res!.json() as { job: { id: string; status: string; draft: { projectId: string; name: string; schedule: unknown } } };
    expect(body.job.status).toBe('done');
    expect(body.job.draft.projectId).toBe('prj_yuri');
    expect(body.job.draft.name).toBe('早间巡检');
    expect(body.job.draft.schedule).toEqual({ kind: 'weekly', timezone: 'Asia/Shanghai', times: ['09:30'], weekdays: [1, 3, 5] });

    const fetched = await dispatch(new Request(`http://localhost/api/yuri/scripts/generate/${body.job.id}`));
    expect(fetched?.status).toBe(200);
    expect(((await fetched!.json()) as { job: { status: string } }).job.status).toBe('done');
  });

  it('returns no_model when no model is configured and supports cancellation', async () => {
    const noModel = createScriptGenerator({
      complete: vi.fn(),
      resolveModel: async () => null,
      listProjects: async () => [],
      listAssistants: () => [],
    });
    const failed = await noModel.start({ prompt: 'test' }).done;
    expect(failed.status).toBe('error');
    expect(failed.errorCode).toBe('no_model');

    let aborted = false;
    const slow = createScriptGenerator({
      complete: (_input, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
      }),
      resolveModel: async () => ({ providerID: 'p', modelID: 'm' }),
      listProjects: async () => [],
      listAssistants: () => [],
    });
    const { job, done } = slow.start({ prompt: 'long task' });
    expect(job.status).toBe('running');
    await new Promise((r) => setTimeout(r, 10));
    expect(slow.cancel(job.id)).toBe(true);
    const final = await done;
    expect(aborted).toBe(true);
    expect(final.status).toBe('cancelled');
  });
});
