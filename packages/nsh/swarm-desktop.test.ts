import { describe, expect, it, vi } from 'vitest';
import {
  buildSwarmRemoteDesktopOpenPayload,
  isSwarmDesktopHostId,
  listSwarmDesktopTargets,
  parseSwarmDesktopHostId,
  SWARM_DESKTOP_HOST_PREFIX,
  swarmDesktopHostId,
  type SwarmDesktopTarget,
} from './swarm-desktop';

describe('swarm-desktop target helpers & discovery', () => {
  it('encodes and parses swarm:<deviceId>:<instanceId> hostIds strictly', () => {
    expect(SWARM_DESKTOP_HOST_PREFIX).toBe('swarm:');
    const id = swarmDesktopHostId('dev-mac-1', 'inst-studio');
    expect(id).toBe('swarm:dev-mac-1:inst-studio');
    expect(isSwarmDesktopHostId(id)).toBe(true);
    expect(parseSwarmDesktopHostId(id)).toEqual({ deviceId: 'dev-mac-1', instanceId: 'inst-studio' });

    expect(isSwarmDesktopHostId('local')).toBe(false);
    expect(isSwarmDesktopHostId('ssh:box')).toBe(false);
    expect(parseSwarmDesktopHostId('swarm:')).toBeNull();
    expect(parseSwarmDesktopHostId('swarm:onlydev')).toBeNull();
    expect(parseSwarmDesktopHostId('swarm:dev/bad:inst')).toBeNull();
    expect(parseSwarmDesktopHostId('swarm:dev:inst?q=1')).toBeNull();
  });

  it('discovers authorized Swarm desktop targets from local Gateway /api/yuri/swarm/desktop/offers?refresh=1', async () => {
    const fetchJson = vi.fn(async (path: string) => {
      if (path === '/api/yuri/swarm/desktop/offers?refresh=1') {
        return {
          status: 200,
          body: {
            offers: [
              {
                id: 'offer-win',
                hostId: 'swarm:dev-win:inst-win',
                deviceId: 'dev-win',
                instanceId: 'inst-win',
                service: 'desktop',
                name: 'Office Windows',
                revision: 'r2',
                expiresAt: Date.now() + 60_000,
                supported: true,
                enabled: true,
                platform: 'windows',
                protocolVersion: 2,
                codecs: ['h264', 'jpeg'],
                virtualDisplay: true,
                metadata: { name: 'Office Windows', platform: 'windows' },
              },
              {
                id: 'offer-mac',
                hostId: 'swarm:dev-mac:inst-mac',
                deviceId: 'dev-mac',
                instanceId: 'inst-mac',
                service: 'desktop',
                name: 'Mac Studio',
                revision: 'r1',
                expiresAt: Date.now() + 60_000,
                supported: true,
                enabled: true,
                platform: 'macos',
                protocolVersion: 2,
                codecs: ['h264', 'jpeg'],
                virtualDisplay: true,
                metadata: { name: 'Mac Studio', platform: 'macos' },
              },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });

    const result = await listSwarmDesktopTargets({
      mode: 'gateway',
      fetchJson,
    });

    expect(result.available).toBe(true);
    expect(result.connected).toBe(true);
    expect(result.targets.map(t => ({ hostId: t.hostId, name: t.name, platform: t.platform, source: t.source }))).toEqual([
      { hostId: 'swarm:dev-mac:inst-mac', name: 'Mac Studio', platform: 'macos', source: 'gateway-swarm' },
      { hostId: 'swarm:dev-win:inst-win', name: 'Office Windows', platform: 'windows', source: 'gateway-swarm' },
    ]);
  });

  it('reports disconnected truthfully when Gateway workspace is unavailable (503)', async () => {
    const result = await listSwarmDesktopTargets({
      mode: 'gateway',
      fetchJson: async () => ({ status: 503, body: { code: 'workspace_unavailable' } }),
    });
    expect(result).toEqual({
      available: true,
      connected: false,
      targets: [],
      reason: 'workspace_unavailable',
    });
  });

  it('discovers pinned Swarm desktop targets on mobile via native swarm.status + swarm.watch, grouping LAN & Relay endpoints and excluding self', async () => {
    const callNative = vi.fn(async (name: string) => {
      if (name === 'swarm.status') {
        return {
          available: true,
          connected: true,
          self: {
            issuerId: 'iss',
            accountId: 'acc',
            networkId: 'net',
            appId: 'yuri',
            deviceId: 'phone-1',
            instanceId: 'inst-phone',
          },
          devices: [
            { deviceId: 'dev-mac', name: 'MacBook Pro', online: true, services: ['desktop', 'catalog'] },
            { deviceId: 'phone-1', name: 'iPhone', online: true, services: [] },
          ],
        };
      }
      if (name === 'swarm.watch') {
        return {
          routes: [
            {
              path: 'lan',
              endpoint: '192.168.1.20:41234',
              offer: {
                id: 'off-1',
                service: 'desktop',
                deviceId: 'dev-mac',
                instanceId: 'inst-mac',
                revision: 'rev-3',
                generation: 2,
                expiresAt: Date.now() + 60_000,
                metadata: {
                  name: 'MacBook Pro',
                  platform: 'macos',
                  protocolVersion: 2,
                  codecs: ['h264', 'jpeg'],
                  virtualDisplay: true,
                  supported: true,
                  enabled: true,
                },
              },
            },
            {
              path: 'relay',
              endpoint: 'wss://relay.example/v1/relay/service-v1',
              offer: {
                id: 'off-1',
                service: 'desktop',
                deviceId: 'dev-mac',
                instanceId: 'inst-mac',
                revision: 'rev-3',
                generation: 2,
                expiresAt: Date.now() + 60_000,
                metadata: {
                  name: 'MacBook Pro',
                  platform: 'macos',
                  protocolVersion: 2,
                  codecs: ['h264', 'jpeg'],
                  virtualDisplay: true,
                  supported: true,
                  enabled: true,
                },
              },
            },
            {
              // Self instance must be excluded
              path: 'local',
              endpoint: '127.0.0.1:1',
              offer: {
                id: 'off-self',
                service: 'desktop',
                deviceId: 'phone-1',
                instanceId: 'inst-phone',
                revision: 'rev-1',
                generation: 1,
                expiresAt: Date.now() + 60_000,
                metadata: { name: 'iPhone' },
              },
            },
          ],
        };
      }
      throw new Error(`unexpected call: ${name}`);
    });

    const result = await listSwarmDesktopTargets({
      mode: 'native',
      callNative,
    });

    expect(result.available).toBe(true);
    expect(result.connected).toBe(true);
    expect(result.targets).toHaveLength(1);
    const target = result.targets[0]!;
    expect(target.hostId).toBe('swarm:dev-mac:inst-mac');
    expect(target.name).toBe('MacBook Pro');
    expect(target.platform).toBe('macos');
    expect(target.offerId).toBe('off-1');
    expect(target.generation).toBe(2);
    expect(target.endpoints).toEqual([
      { path: 'lan', address: '192.168.1.20:41234' },
      { path: 'relay', address: 'wss://relay.example/v1/relay/service-v1' },
    ]);

    const openPayload = buildSwarmRemoteDesktopOpenPayload(target as SwarmDesktopTarget);
    expect(openPayload).toEqual({
      deviceId: 'dev-mac',
      instanceId: 'inst-mac',
      offerId: 'off-1',
      revision: 'rev-3',
      generation: 2,
      name: 'MacBook Pro',
      endpoints: [
        { path: 'lan', address: '192.168.1.20:41234' },
        { path: 'relay', address: 'wss://relay.example/v1/relay/service-v1' },
      ],
    });
  });
});
