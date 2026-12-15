import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig, GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { SqliteManagerLive } from '../../core/sqlite.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { AutomationOwnerLive } from './owner.ts';
import { AutomationPorts, type AutomationPortsData } from './ports.ts';
import { NextPrompt, NextPromptLive, registerNextPromptRoutes } from './next-prompt.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function boot({ automation }: { automation: AutomationPortsData }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-next-prompt-'));
  const core = Layer.mergeAll(CanonicalEventBusLive, AutomationOwnerLive, Layer.succeed(AutomationPorts, automation)).pipe(
    Layer.provide(SqliteManagerLive),
    Layer.provide(Layer.succeed(GatewayConfig, buildGatewayConfig({ dataDir, runtime: 'test' }))),
  );
  const runtime = ManagedRuntime.make(NextPromptLive.pipe(Layer.provideMerge(core)));
  cleanups.push(async () => {
    await runtime.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { bus, nextPrompt } = await runtime.runPromise(Effect.gen(function* () {
    return { bus: yield* CanonicalEventBus, nextPrompt: yield* NextPrompt };
  }));
  const router = new GatewayRouter();
  registerNextPromptRoutes(router, nextPrompt);
  const call = async (method: string, url: string) => {
    const res = await runtime.runPromise(router.handle(new Request(`http://gateway.test${url}`, { method })));
    return { body: await res.json() as { text: string } };
  };
  return { runtime, bus, nextPrompt, call };
}

describe('next prompt', () => {
  it('discards a late next prompt and skips hidden sessions, replicated events and unsafe suggestions', async () => {
    let finish!: (text: string) => void;
    const pending = new Promise<string>((resolve) => { finish = resolve; });
    const generated: string[] = [];
    const answers = ['<NONE>', '/undo', 'one\ntwo', '继续', '检查一下更新后的结果'];
    const h = await boot({ automation: { upstream: async (path) => {
      const id = path.split('/')[2];
      if (!path.endsWith('/generate')) return { ok: true, status: 200, body: { id,
        parentID: id === 'child' ? 'root' : null, title: id === 'hidden' ? '[Scheduled] job' : 'chat' } };
      generated.push(id!);
      const text = id === 'slow' ? await pending : answers[Number(id)];
      return { ok: true, status: 200, body: { data: { text } } };
    } } });
    const emit = (sessionId: string, type = 'session.execution.succeeded') => h.runtime.runPromise(h.bus.publish({
      type, sessionId, properties: { sessionID: sessionId, durable: { sync: sessionId === 'sync' } },
    }));
    await emit('slow');
    await vi.waitFor(() => expect(generated).toEqual(['slow']));
    await emit('slow', 'session.execution.started');
    finish('这条已经过期');
    for (const id of ['child', 'hidden', 'sync', '0', '1', '2', '3', '4']) await emit(id);
    const snapshot = h.nextPrompt.snapshot;
    await vi.waitFor(() => expect(snapshot('4').text).toBe(answers[4]));
    expect(generated).toEqual(['slow', '0', '1', '2', '3', '4']);
    for (const id of ['slow', '0', '1', '2', '3']) expect(snapshot(id).text).toBe('');
  });

  it('generates one next prompt without viewers and shares it across later reads', async () => {
    let posts = 0;
    const h = await boot({ automation: { upstream: async (path, options) => {
      if (path === '/session/root/generate' && options?.method === 'POST') {
        posts++;
        return { ok: true, status: 200, body: { data: { text: '跑一下回归测试' } } };
      }
      return { ok: true, status: 200, body: { data: { id: 'root', directory: '/work' } } };
    } } });
    const emit = (type: string, seq: number) => h.runtime.runPromise(h.bus.publish({
      type, sessionId: 'root', properties: { sessionID: 'root', durable: { seq } },
    }));
    const read = () => h.call('GET', '/api/yuri/session/root/next-prompt');
    const tips: CanonicalEvent[] = [];
    const unsubscribe = h.bus.onEvent!((event) => { if (event.type === 'yuri:session-next-prompt-changed') tips.push(event); });
    await emit('session.execution.succeeded', 3);
    await emit('session.execution.succeeded', 3);
    await vi.waitFor(() => expect(tips).toHaveLength(1));
    unsubscribe();
    expect(tips[0]?.directory).toBe('/work');
    expect(tips[0]?.properties).toEqual({ sessionID: 'root' });
    for (const result of await Promise.all([read(), read()])) expect(result.body.text).toBe('跑一下回归测试');
    await emit('session.execution.started', 4);
    await emit('session.execution.succeeded', 3);
    expect((await read()).body.text).toBe('');
    expect(posts).toBe(1);
  });

  it('unwraps balanced outer quotes while still rejecting quoted unsafe or generic suggestions and logs safe diagnostics', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const answers: Record<string, string> = {
        q1: '"把后端部署到开发机"',
        q2: '“推送到远端分支”',
        q3: '「跑一下真机回归」',
        q4: '"/undo"',
        q5: '"<NONE>"',
        q6: '"继续"',
        q7: '"未闭合引号',
      };
      const h = await boot({ automation: { upstream: async (path) => {
        const id = path.split('/')[2]!;
        if (!path.endsWith('/generate')) return { ok: true, status: 200, body: { data: { id, directory: '/work' } } };
        if (id === 'fail503') return { ok: false, status: 503, body: { error: 'busy' } };
        return { ok: true, status: 200, body: { data: { text: answers[id] ?? '' } } };
      } } });
      const emit = (sessionId: string) => h.runtime.runPromise(h.bus.publish({
        type: 'session.execution.succeeded', sessionId, properties: { sessionID: sessionId },
      }));
      for (const id of [...Object.keys(answers), 'fail503']) await emit(id);
      await vi.waitFor(() => expect(h.nextPrompt.snapshot('q3').text).toBe('跑一下真机回归'));
      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session=fail503 stage=generate status=503')));
      expect(h.nextPrompt.snapshot('q1').text).toBe('把后端部署到开发机');
      expect(h.nextPrompt.snapshot('q2').text).toBe('推送到远端分支');
      for (const id of ['q4', 'q5', 'q6', 'q7', 'fail503']) expect(h.nextPrompt.snapshot(id).text).toBe('');
      const infoLogs = infoSpy.mock.calls.map((args) => String(args[0]));
      expect(infoLogs.some((line) => line.includes('session=q1 outcome=ok'))).toBe(true);
      expect(infoLogs.some((line) => line.includes('session=q4 outcome=unsafe_prefix'))).toBe(true);
      expect(infoLogs.some((line) => line.includes('session=q5 outcome=none'))).toBe(true);
      expect(infoLogs.some((line) => line.includes('session=q6 outcome=generic'))).toBe(true);
      // Diagnostic logs must never include user/model suggestion text.
      expect(infoLogs.every((line) => !line.includes('把后端部署到开发机') && !line.includes('/undo'))).toBe(true);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

});
