import { describe, expect, it, vi } from 'vitest';
import type { FleetSkillAdapter } from '../../gui-customization/fleet.ts';
import { builtinScriptApi } from '../builtin-api.ts';
import type { JsonObject, ScriptCallContext } from '../contract.ts';
import { makeFleetHandlers } from './fleet.ts';

function setup() {
  const fleet = {
    fileOnHost: vi.fn<FleetSkillAdapter['fileOnHost']>(async () => ({ text: 'ok' })),
    listFleet: vi.fn<FleetSkillAdapter['listFleet']>(async (opts) => opts?.host ? { models: ['p/m'] } : { hosts: [] }),
    delegate: vi.fn<FleetSkillAdapter['delegate']>(async () => ({ id: 'd' })),
    execOnHost: vi.fn<FleetSkillAdapter['execOnHost']>(async () => ({ exitCode: 0 })),
    getStatus: vi.fn<FleetSkillAdapter['getStatus']>(),
    cancel: vi.fn<FleetSkillAdapter['cancel']>(),
  };
  const controller = new AbortController();
  const ctx: ScriptCallContext = {
    runId: 'r', trigger: 'scheduled', caller: { kind: 'user' }, signal: controller.signal,
    task: { projectId: 'p', taskId: 't', name: 'Job' },
  };
  const handlers = makeFleetHandlers({ fleet: () => fleet, resolveParent: async () => undefined });
  return { ctx, fleet, handlers, controller };
}

describe('Fleet script tools', () => {
  it('advertises only available methods and loads models on demand without allowing disabled hosts', async () => {
    const { ctx, fleet, handlers } = setup();
    const methods = builtinScriptApi.filter((method) => method.name.startsWith('yuri.fleet.'));
    expect(methods.map((m) => m.name).sort()).toEqual(Object.keys(handlers).map((name) => `yuri.${name}`).sort());
    expect(JSON.stringify(methods)).not.toContain('includeOff');
    expect(await handlers['fleet.list']!([], ctx)).toEqual({ hosts: [] });
    expect(await handlers['fleet.list']!([{ host: 'worker', directory: '/work' }], ctx)).toEqual({ models: ['p/m'] });
    await expect(handlers['fleet.list']!([{ directory: '/work' }], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(handlers['fleet.list']!([{ includeOff: true }], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    expect(fleet.listFleet.mock.calls).toEqual([[{}], [{ host: 'worker', directory: '/work' }]]);
  });

  it('keeps identical task IDs in different projects isolated, including retries with the same launch key', async () => {
    const { ctx, fleet, handlers } = setup();
    const input = { host: 'worker', task: 'check', launchKey: 'daily', model: { providerID: 'p', modelID: 'm', variant: 'high' } };
    await handlers['fleet.delegate']!([input], ctx);
    await handlers['fleet.delegate']!([input], { ...ctx, runId: 'retry' });
    await handlers['fleet.delegate']!([input], { ...ctx, task: { ...ctx.task!, projectId: 'other' } });
    const [first, retry, other] = fleet.delegate.mock.calls;
    expect(first![0]).toMatchObject({ wait: 'sync', model: input.model });
    expect(first![0].launchKey).toBeTruthy();
    expect(retry).toEqual(first);
    expect(other![0].launchKey).not.toBe(first![0].launchKey);
    expect(other![1].parentId).not.toBe(first![1].parentId);
    const assistant = { host: 'worker', mode: 'assistant', assistantId: 'a', task: 'report' };
    await handlers['fleet.delegate']!([assistant], ctx);
    expect(fleet.delegate).toHaveBeenLastCalledWith(expect.objectContaining(assistant), first![1], ctx.signal);
  });

  it('forwards an explicit engine from automation and rejects invalid combinations', async () => {
    const { ctx, fleet, handlers } = setup();
    const images = [{ mime: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' }];
    const input = { host: 'worker', task: 'inspect', engine: 'acp-remote-only', model: 'native', images };
    await handlers['fleet.delegate']!([input], ctx);
    expect(fleet.delegate.mock.calls[0]![0]).toMatchObject({ ...input, wait: 'sync' });
    const patches: JsonObject[] = [{ engine: 'unknown' }, { engine: null }, { mode: 'assistant' }, { images: [{ path: '/outside' }] }];
    for (const patch of patches) {
      await expect(handlers['fleet.delegate']!([{ ...input, ...patch }], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    }
    expect(fleet.delegate).toHaveBeenCalledTimes(1);
  });

  it('lets the service select the target host default without a parent model', async () => {
    const { ctx, fleet, handlers } = setup();
    const input = { host: 'worker', task: 'check' };
    expect(await handlers['fleet.delegate']!([input], ctx)).toEqual({ id: 'd' });
    const [request, caller] = fleet.delegate.mock.calls[0]!;
    expect(request.model).toBeUndefined();
    expect(caller.model).toBeUndefined();
    expect(caller.parentId).toMatch(/^script:/);
  });

  it('rejects forged caller fields and malformed options before invoking the adapter', async () => {
    const { ctx, fleet, handlers } = setup();
    const input = { host: 'worker', task: 'check', model: 'p/m' };
    const patches: JsonObject[] = [{ wait: true }, { mode: 'other' }, { parentId: 'foreign' }, { host: '' }, { model: 'bad' },
      { model: { providerID: 'p', modelID: 'm', extra: true } }];
    for (const patch of patches) {
      await expect(handlers['fleet.delegate']!([{ ...input, ...patch }], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    }
    await expect(handlers['fleet.status']!([{ parentId: 'foreign' }], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(handlers['fleet.cancel']!(['id', 'foreign'], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    for (const method of Object.values(fleet)) expect(method).not.toHaveBeenCalled();
  });

  it('propagates cancellation and service errors without local fallback', async () => {
    const { ctx, fleet, handlers, controller } = setup();
    const input = { host: 'worker', command: 'uname', timeoutMs: 3000, maxOutputBytes: 1024 };
    fleet.execOnHost.mockRejectedValueOnce(Object.assign(new Error('disabled'), { code: 'host_access_denied' }));
    await expect(handlers['fleet.exec']!([input], ctx)).rejects.toMatchObject({ code: 'host_access_denied' });
    expect(fleet.execOnHost).toHaveBeenCalledWith(input, expect.objectContaining({ parentKind: 'api' }), ctx.signal);
    controller.abort();
    await expect(handlers['fleet.exec']!([input], ctx)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fleet.execOnHost).toHaveBeenCalledTimes(1);
  });
});
