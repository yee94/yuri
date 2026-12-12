import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayConfigData } from '../../core/config.ts';
import { createHostUpdateService } from './host-update.ts';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-host-update-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const service = (adapter: GatewayConfigData['hostUpdateAdapter'], currentVersion = '1.0.0') =>
  createHostUpdateService({
    config: { hostUpdateStateFile: path.join(dir, 'state.json'), hostUpdateAdapter: adapter } as GatewayConfigData,
    currentVersion,
    serverId: () => 'server-1',
  });

describe('host update support reporting', () => {
  it('reports the adapter reason, not a generic one, and keeps supported distinct from checkError', async () => {
    const result = await service({ host: 'cli', supported: false, reason: 'service_managed_installation' }).get('stable');
    expect(result).toMatchObject({ host: 'cli', supported: false, reason: 'service_managed_installation', checkError: null, update: null });
  });

  it('keeps the generic reason only when no adapter is injected', async () => {
    expect(await service(undefined).get('stable')).toMatchObject({ supported: false, reason: 'host_update_unsupported' });
  });

  it('refreshes adapter support before inspecting', async () => {
    const adapter: NonNullable<GatewayConfigData['hostUpdateAdapter']> = {
      host: 'cli', supported: true, reason: null,
      inspect: vi.fn(async () => ({ version: '1.1.0', kind: 'cli-package', integrity: 'x' })),
      async refreshSupport() {
        adapter.supported = false;
        adapter.reason = 'registered_writable_daemon_required';
      },
    };
    const result = await service(adapter).get('stable');
    expect(result).toMatchObject({ supported: false, reason: 'registered_writable_daemon_required', available: false });
    expect(adapter.inspect).not.toHaveBeenCalled();
  });

  it('reports a failed release check as checkError while the installation stays supported', async () => {
    const result = await service({ host: 'cli', supported: true, reason: null, inspect: async () => { throw new Error('offline'); } }).get('stable');
    expect(result).toMatchObject({ supported: true, reason: null, checkError: 'update_check_failed', checkFailed: true });
  });

  it('offers a plan and exposes the specific reason when start is refused', async () => {
    const host = service({ host: 'cli', supported: false, reason: 'development_installation' });
    await expect(host.start({ version: '1.1.0', channel: 'stable', planId: 'p' }))
      .rejects.toMatchObject({ code: 'host_update_unsupported', message: 'development_installation' });
  });

  it('maps a failed readiness probe to update_not_ready with the probe message', async () => {
    const adapter: NonNullable<GatewayConfigData['hostUpdateAdapter']> = {
      host: 'cli', supported: true, reason: null,
      inspect: async () => ({ version: '1.1.0', kind: 'cli-package', integrity: 'x' }),
      assertReady: async () => { throw new Error('probe failed'); },
      execute: async () => {},
    };
    const host = service(adapter);
    const { update } = (await host.get('stable')) as unknown as { update: { planId: string } };
    await expect(host.start({ version: '1.1.0', channel: 'stable', planId: update.planId }))
      .rejects.toMatchObject({ code: 'update_not_ready', message: 'probe failed' });
    expect(host.isBusy()).toBe(false);
  });
});
