import { describe, expect, it, vi } from 'vitest';
import {
  applyConfigSync,
  computeGroupCounterpartDeletes,
  countSelectedItems,
  defaultSelectionsFromInventory,
  formatSyncBytes,
  inspectConfigSync,
  isInventoryEmpty,
  normalizeInventory,
} from './desktop-config-sync-core';

describe('desktop-config-sync-core', () => {
  it('normalizes inventories and defaults sensitive credentials/magpie unchecked', () => {
    const inv = normalizeInventory({
      files: [{ path: 'opencode.jsonc', bytes: 512 }, { path: 'AGENTS.md', bytes: 120 }],
      directories: [{ path: 'skills', fileCount: 3, bytes: 2048 }],
      agentsRoot: { fileCount: 4, bytes: 4096 },
      providerCredentials: { count: 2, providers: ['openai', 'anthropic'] },
      magpie: { configured: true, fileCount: 2, bytes: 900 },
    });

    expect(isInventoryEmpty(inv)).toBe(false);
    const sel = defaultSelectionsFromInventory(inv);
    expect(sel).toEqual({
      files: ['opencode.jsonc', 'AGENTS.md'],
      directories: ['skills'],
      agentsRoot: true,
      providerCredentials: false,
      magpie: false,
    });
    expect(countSelectedItems(sel)).toBe(4);
    expect(formatSyncBytes(1536)).toBe('1.5 KB');
  });

  it('computes primary config group counterpart deletes only when a primary file is selected', () => {
    expect(
      computeGroupCounterpartDeletes(['opencode.jsonc'], ['opencode.json', 'config.json', 'AGENTS.md']),
    ).toEqual(['config.json', 'opencode.json']);
    expect(computeGroupCounterpartDeletes(['AGENTS.md'], ['opencode.json'])).toEqual([]);
    expect(computeGroupCounterpartDeletes(['opencode.json'], ['opencode.json'])).toEqual([]);
  });

  it('uses local gateway remote proxy for SSH/direct targets and boots local server when absent', async () => {
    let localActivated = false;
    const calls: Array<{ name: string; body: Record<string, unknown> }> = [];
    const nativeFn = vi.fn(async (name: string, body: Record<string, unknown> = {}) => {
      calls.push({ name, body });
      if (name === 'connection.activate' && body.id === 'local') {
        if (!localActivated) throw new Error('local_not_registered');
        return { runtimeScope: { hostID: 'local', lease: 'lease-local' } };
      }
      if (name === 'desktop.localServer.ensure') {
        localActivated = true;
        return { ok: true };
      }
      if (name === 'runtime.request' && body.path === '/api/yuri/config-sync/remote/dev-1/inspect') {
        return {
          status: 200,
          body: {
            sourceInventory: {
              files: [{ path: 'AGENTS.md', bytes: 42 }],
              directories: [],
              agentsRoot: null,
              providerCredentials: null,
              magpie: null,
            },
            destinationExisting: ['AGENTS.md'],
            destinationAgentsRootExists: false,
            destinationProviderCredentialsExists: false,
            destinationMagpieExists: false,
            runs: [],
          },
        };
      }
      if (name === 'runtime.request' && body.path === '/api/yuri/config-sync/remote/dev-1/apply') {
        return {
          status: 200,
          body: {
            ok: true,
            syncRunId: 'sync-1',
            runs: [
              {
                id: 'sync-1',
                instanceId: 'ssh:dev-1',
                direction: 'push',
                status: 'success',
                startedAt: 100,
                endedAt: 200,
                summary: { files: 1, directories: 0, agentsRoot: false, providerCredentials: false, magpie: false },
              },
            ],
          },
        };
      }
      throw new Error(`unexpected native call: ${name} ${JSON.stringify(body)}`);
    });

    const target = { connectionId: 'ssh:dev-1', label: 'Dev', transport: 'ssh' as const, sshHostId: 'dev-1' };
    const inspection = await inspectConfigSync(target, 'push', { nativeFn: nativeFn as never });
    expect(inspection.sourceInventory.files).toEqual([{ path: 'AGENTS.md', bytes: 42 }]);
    expect(inspection.destinationExisting).toEqual(['AGENTS.md']);
    expect(calls.some(c => c.name === 'desktop.localServer.ensure')).toBe(true);

    const applied = await applyConfigSync(
      target,
      'push',
      { files: ['AGENTS.md'], directories: [], agentsRoot: false, providerCredentials: false, magpie: false },
      { nativeFn: nativeFn as never },
    );
    expect(applied.ok).toBe(true);
    expect(applied.runs[0]?.id).toBe('sync-1');
  });

  it('uses dual-scope base64 pipeline for relay targets and aborts on transfer failure', async () => {
    let failOnPut = false;
    const calledPaths: string[] = [];
    const nativeFn = vi.fn(async (name: string, body: Record<string, unknown> = {}) => {
      if (name === 'connection.activate') {
        return { runtimeScope: { hostID: String(body.id), lease: `lease-${body.id}` } };
      }
      if (name === 'runtime.request') {
        const path = String(body.path ?? '');
        const hostID = (body.expectedHost as { hostID?: string })?.hostID;
        calledPaths.push(`${hostID}:${body.method}:${path}`);
        if (path === '/api/yuri/config-sync/probe') {
          return {
            status: 200,
            body: {
              inventory: { files: [{ path: 'AGENTS.md', bytes: 10 }], directories: [], agentsRoot: null },
              remoteExisting: ['AGENTS.md'],
              remoteAgentsRootExists: false,
            },
          };
        }
        if (path === '/api/yuri/config-sync/prepare') return { status: 200, body: { ok: true } };
        if (path.startsWith('/api/yuri/config-sync/download/config')) {
          return { status: 200, mime: 'application/gzip', base64: 'H4sIAAAAAAAA/w==', headers: {} };
        }
        if (path.startsWith('/api/yuri/config-sync/put/config')) {
          expect(body.body).toEqual({ encoding: 'base64', data: 'H4sIAAAAAAAA/w==' });
          if (failOnPut) return { status: 500, body: { code: 'sync_put_failed' } };
          return { status: 200, body: { ok: true } };
        }
        if (path === '/api/yuri/config-sync/finalize') return { status: 200, body: { ok: true } };
        if (path === '/api/yuri/config-sync/abort') return { status: 200, body: { ok: true } };
        if (path.startsWith('/api/yuri/config-sync/runs')) return { status: 200, body: { runs: [] } };
      }
      throw new Error(`unexpected call ${name}`);
    });

    const target = { connectionId: 'relay-1', label: 'Cloud Mac', transport: 'relay' as const };
    const inspected = await inspectConfigSync(target, 'push', { nativeFn: nativeFn as never });
    expect(inspected.destinationExisting).toEqual(['AGENTS.md']);

    const ok = await applyConfigSync(
      target,
      'push',
      { files: ['AGENTS.md'], directories: [], agentsRoot: false, providerCredentials: false, magpie: false },
      { nativeFn: nativeFn as never },
    );
    expect(ok.ok).toBe(true);
    expect(calledPaths.some(p => p.startsWith('relay-1:POST:/api/yuri/config-sync/finalize'))).toBe(true);

    failOnPut = true;
    await expect(
      applyConfigSync(
        target,
        'push',
        { files: ['AGENTS.md'], directories: [], agentsRoot: false, providerCredentials: false, magpie: false },
        { nativeFn: nativeFn as never },
      ),
    ).rejects.toThrow('sync_put_failed');
    expect(calledPaths.some(p => p.startsWith('relay-1:POST:/api/yuri/config-sync/abort'))).toBe(true);
  });
});
