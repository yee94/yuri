import { describe, expect, it, vi } from 'vitest';
import { type ScriptCallContext } from '../contract.ts';
import { makeHostsHandlers, type HostsHandlerDeps } from './hosts.ts';

const target = { hubId: 'hub', hostId: 'host', instanceId: 'inst' };
const ctx: ScriptCallContext = { runId: 'r', trigger: 'adhoc', caller: { kind: 'user' }, task: null, signal: new AbortController().signal };

describe('hosts.list', () => {
  it('returns only whitelisted fields', async () => {
    const listRemoteHosts = vi.fn(async () => ({
      hosts: [{ name: 'Box', source: 'ssh', target, password: 'secret' } as never],
      failed: [{ hostId: 'h2', code: 'remote_unavailable' }],
    }));
    const handlers = makeHostsHandlers({ listRemoteHosts } as HostsHandlerDeps);
    const out = (await handlers['hosts.list']!([], ctx)) as Record<string, unknown>;
    expect(out).toEqual({
      hosts: [{ name: 'Box', source: 'ssh', target }],
      failed: [{ hostId: 'h2', code: 'remote_unavailable' }],
      complete: false,
    });
  });

  it('rejects arguments and surfaces a malformed host target', async () => {
    const handlers = makeHostsHandlers({
      listRemoteHosts: vi.fn(async () => ({ hosts: [{ name: 'Bad', target: { hubId: 'h' } as never }] })),
    });
    await expect(handlers['hosts.list']!(['x'], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(handlers['hosts.list']!([], ctx)).rejects.toMatchObject({ code: 'validation_error' });
  });
});
