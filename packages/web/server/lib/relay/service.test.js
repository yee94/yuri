import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const relayMocks = vi.hoisted(() => ({
  starts: [],
  stops: [],
  identityReads: 0,
}));

vi.mock('./identity.js', () => ({
  createRelayIdentityRuntime: () => ({
    getRelayIdentity: async () => {
      relayMocks.identityReads += 1;
      return {
        serverId: 'server-test',
        hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
      };
    },
  }),
}));

vi.mock('./host-client.js', () => ({
  startRelayHost: (options) => {
    relayMocks.starts.push(options.relayUrl);
    const stop = vi.fn(() => relayMocks.stops.push(options.relayUrl));
    return {
      stop,
      getStatus: () => ({ state: 'connecting', lastError: null, connectedClients: 0 }),
    };
  },
}));

import {
  createRelayService,
  DEFAULT_RELAY_URL as PRODUCT_RELAY_URL,
  derivePushSendUrlFromRelayUrl,
  isRelayHostRuntime,
  RELAY_HOST_DESKTOP_ONLY_MESSAGE,
  resolveEffectiveRelayUrl,
} from './service.js';

const DEFAULT_RELAY_URL = 'wss://relay.example/ws';
const createSettingsHarness = (initial = { privateRelay: { relayUrl: DEFAULT_RELAY_URL } }) => {
  let settings = initial;
  return {
    read: async () => settings,
    write: async (next) => { settings = next; },
    current: () => settings,
  };
};

const createTestRelayService = ({ canHostRelay = true, ...overrides } = {}) => {
  const settings = createSettingsHarness();
  const service = createRelayService({
    crypto: {},
    readSettingsFromDiskMigrated: settings.read,
    writeSettingsToDisk: settings.write,
    getLocalPort: () => 3000,
    canHostRelay: () => canHostRelay,
    ...overrides,
  });
  return { service, settings };
};

describe('derivePushSendUrlFromRelayUrl', () => {
  it('converts wss and ws canonical relay URLs to the fixed push send path', () => {
    expect(derivePushSendUrlFromRelayUrl('wss://relay.example.com/ws')).toBe(
      'https://relay.example.com/v1/push/send',
    );
    expect(derivePushSendUrlFromRelayUrl('ws://127.0.0.1:8787/custom')).toBe(
      'http://127.0.0.1:8787/v1/push/send',
    );
    expect(derivePushSendUrlFromRelayUrl('wss://relay.example:8443/any/path?token=secret#frag')).toBe(
      'https://relay.example:8443/v1/push/send',
    );
  });

  it('rejects userinfo and non-ws(s) URLs', () => {
    expect(derivePushSendUrlFromRelayUrl('wss://user:pass@relay.example/ws')).toBeNull();
    expect(derivePushSendUrlFromRelayUrl('https://relay.example.com/ws')).toBeNull();
    expect(derivePushSendUrlFromRelayUrl('http://relay.example/v1/push/send')).toBeNull();
    expect(derivePushSendUrlFromRelayUrl('')).toBeNull();
    expect(derivePushSendUrlFromRelayUrl(null)).toBeNull();
  });
});

describe('resolveEffectiveRelayUrl', () => {
  afterEach(() => {
    delete process.env.YURI_RELAY_URL;
  });

  it('prefers saved settings over a valid env URL, and uses env only as a fallback', () => {
    expect(resolveEffectiveRelayUrl()).toBe(PRODUCT_RELAY_URL);
    expect(PRODUCT_RELAY_URL).toBe('wss://relay.useyuri.top/ws');
    expect(
      resolveEffectiveRelayUrl({
        settings: { privateRelay: { relayUrl: 'wss://settings.example/ws' } },
      }),
    ).toBe('wss://settings.example/ws');

    process.env.YURI_RELAY_URL = 'wss://env.example/ws?x=1#frag';
    expect(resolveEffectiveRelayUrl()).toBe('wss://env.example/ws');
    expect(
      resolveEffectiveRelayUrl({
        settings: { privateRelay: { relayUrl: 'wss://settings.example/ws' } },
      }),
    ).toBe('wss://settings.example/ws');
  });

  it('ignores an invalid env URL and falls through to settings', () => {
    process.env.YURI_RELAY_URL = 'https://not-a-relay.example/ws';
    expect(
      resolveEffectiveRelayUrl({
        settings: { privateRelay: { relayUrl: 'wss://settings.example/ws' } },
      }),
    ).toBe('wss://settings.example/ws');
  });
});

describe('relay service pairing endpoint', () => {
  afterEach(() => {
    relayMocks.starts.length = 0;
    relayMocks.stops.length = 0;
    relayMocks.identityReads = 0;
    delete process.env.YURI_RELAY_URL;
  });

  it('starts only one host per endpoint during concurrent startup and stops every started host', async () => {
    const { service, settings } = createTestRelayService({ hasRelayDemand: async () => true });
    await settings.write({ privateRelay: { enabled: true, relayUrl: DEFAULT_RELAY_URL } });

    try {
      await Promise.all([service.reconcile(), service.reconcile()]);
      expect(relayMocks.starts).toEqual([DEFAULT_RELAY_URL]);
    } finally {
      service.stop();
    }
    expect(relayMocks.stops).toEqual(relayMocks.starts);
  });

  it('persists the product default for first pairing when no endpoint was saved', async () => {
    const { service, settings } = createTestRelayService();
    await settings.write({});
    try {
      const candidate = await service.ensureEnabledForPairing();
      expect(candidate.relayUrl).toBe(PRODUCT_RELAY_URL);
      expect(settings.current()).toMatchObject({ privateRelay: { enabled: true, relayUrl: PRODUCT_RELAY_URL } });
      expect(relayMocks.starts).toEqual([PRODUCT_RELAY_URL]);
    } finally {
      service.stop();
    }
  });

  it('appends a new pairing endpoint (multi-relay) while keeping the primary', async () => {
    const { service, settings } = createTestRelayService();

    const initial = await service.ensureEnabledForPairing();
    expect(initial.relayUrl).toBe(DEFAULT_RELAY_URL);

    const custom = await service.ensureEnabledForPairing('wss://relay.example/custom');
    expect(custom.relayUrl).toBe('wss://relay.example/custom');
    // The primary stays live; the custom endpoint is hosted alongside it so
    // devices paired over the old endpoint keep working.
    expect(relayMocks.starts).toEqual([DEFAULT_RELAY_URL, 'wss://relay.example/custom']);
    expect(relayMocks.stops).toEqual([]);
    expect(settings.current()).toMatchObject({
      privateRelay: { enabled: true, relayUrl: DEFAULT_RELAY_URL, extraRelayUrls: ['wss://relay.example/custom'] },
    });

    // Pairing again over the same endpoint is idempotent (no duplicate host).
    const again = await service.ensureEnabledForPairing('wss://relay.example/custom');
    expect(again.relayUrl).toBe('wss://relay.example/custom');
    expect(relayMocks.starts).toEqual([DEFAULT_RELAY_URL, 'wss://relay.example/custom']);
  });

  it('strips query and fragment before persisting a custom endpoint', async () => {
    const { service, settings } = createTestRelayService();

    const candidate = await service.ensureEnabledForPairing('wss://relay.example/custom?token=secret#frag');
    expect(candidate.relayUrl).toBe('wss://relay.example/custom');
    expect(settings.current()).toMatchObject({
      privateRelay: { enabled: true, relayUrl: DEFAULT_RELAY_URL, extraRelayUrls: ['wss://relay.example/custom'] },
    });
  });

  it('rejects userinfo in a custom endpoint without falling back to the default', async () => {
    const { service, settings } = createTestRelayService();

    await expect(service.ensureEnabledForPairing('wss://user:pass@relay.example/ws')).rejects.toMatchObject({
      message: 'Relay URL must use ws:// or wss://',
      statusCode: 400,
    });
    expect(settings.current()).toEqual({ privateRelay: { relayUrl: DEFAULT_RELAY_URL } });
    expect(relayMocks.starts).toEqual([]);
  });

  it('restores saved primary and additional endpoints despite a changed environment', async () => {
    process.env.YURI_RELAY_URL = 'wss://pinned.example/ws';
    const { service, settings } = createTestRelayService({ hasRelayDemand: async () => true });
    await settings.write({ privateRelay: { enabled: true, relayUrl: DEFAULT_RELAY_URL, extraRelayUrls: ['wss://saved.example/ws'] } });
    try {
      await service.reconcile();
      expect((await service.getPairingCandidate()).relayUrl).toBe(DEFAULT_RELAY_URL);
      expect(relayMocks.starts).toEqual([DEFAULT_RELAY_URL, 'wss://saved.example/ws']);
    } finally {
      service.stop();
    }
  });

  it('returns 400 from enable when the endpoint embeds userinfo instead of falling back', async () => {
    const { service, settings } = createTestRelayService();
    const app = express();
    service.registerRoutes(app);

    await request(app)
      .post('/api/yuri/relay/enable')
      .send({ relayUrl: 'wss://user:pass@relay.example/ws' })
      .expect(400, { error: 'Relay URL must use ws:// or wss://' });

    expect(settings.current()).toEqual({ privateRelay: { relayUrl: DEFAULT_RELAY_URL } });
    expect(relayMocks.starts).toEqual([]);
  });

  it('persists a canonical enable endpoint without query or fragment', async () => {
    const { service, settings } = createTestRelayService();
    const app = express();
    service.registerRoutes(app);

    await request(app)
      .post('/api/yuri/relay/enable')
      .send({ relayUrl: 'wss://relay.example/custom?x=1#frag' })
      .expect(200);

    expect(settings.current()).toMatchObject({
      privateRelay: { enabled: true, relayUrl: 'wss://relay.example/custom' },
    });
    expect(relayMocks.starts).toEqual(['wss://relay.example/custom']);
  });

  it('invokes onRelayUrlChanged only when the canonical primary URL actually changes', async () => {
    const onRelayUrlChanged = vi.fn(async () => {});
    const { service } = createTestRelayService({ onRelayUrlChanged });

    await service.ensureEnabledForPairing();
    expect(onRelayUrlChanged).not.toHaveBeenCalled();

    // Appending an extra endpoint does not touch the primary → the push relay
    // registration (derived from the primary) stays valid.
    await service.ensureEnabledForPairing('wss://relay.example/custom');
    expect(onRelayUrlChanged).not.toHaveBeenCalled();

    await service.ensureEnabledForPairing('wss://relay.example/custom?x=1#frag');
    expect(onRelayUrlChanged).not.toHaveBeenCalled();

    // Changing the primary via /relay/enable does.
    const app = express();
    service.registerRoutes(app);
    await request(app)
      .post('/api/yuri/relay/enable')
      .send({ relayUrl: 'wss://relay.example/other' })
      .expect(200);
    expect(onRelayUrlChanged).toHaveBeenCalledTimes(1);

    await request(app)
      .post('/api/yuri/relay/enable')
      .send({ relayUrl: 'wss://relay.example/other' })
      .expect(200);
    expect(onRelayUrlChanged).toHaveBeenCalledTimes(1);
  });

  it('lets a stored pairing or explicit primary change take precedence over the environment', async () => {
    process.env.YURI_RELAY_URL = 'wss://pinned.example/ws';
    const onRelayUrlChanged = vi.fn(async () => {});
    const { service } = createTestRelayService({ onRelayUrlChanged });
    const app = express();
    service.registerRoutes(app);

    const candidate = await service.ensureEnabledForPairing('wss://custom.example/ws');
    expect(candidate.relayUrl).toBe('wss://custom.example/ws');
    expect(onRelayUrlChanged).not.toHaveBeenCalled();

    await request(app)
      .post('/api/yuri/relay/enable')
      .send({ relayUrl: 'wss://custom.example/ws' })
      .expect(200);
    expect(onRelayUrlChanged).toHaveBeenCalledOnce();
    expect(await service.getStatus()).toMatchObject({ relayUrl: 'wss://custom.example/ws', relayUrlLocked: false });
  });

  it('continues the primary switch when onRelayUrlChanged fails', async () => {
    const onRelayUrlChanged = vi.fn(async () => {
      throw new Error('push relay unavailable');
    });
    const logger = { warn: vi.fn() };
    const { service } = createTestRelayService({ onRelayUrlChanged, logger });
    const app = express();
    service.registerRoutes(app);

    await request(app)
      .post('/api/yuri/relay/enable')
      .send({ relayUrl: 'wss://relay.example/custom' })
      .expect(200);
    expect(onRelayUrlChanged).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('push token re-register failed'));
    expect(relayMocks.starts).toEqual(['wss://relay.example/custom']);
  });

  it('exposes every configured endpoint in status and pairing candidates', async () => {
    const { service } = createTestRelayService();
    await service.ensureEnabledForPairing('wss://relay.example/custom');

    const status = await service.getStatus();
    expect(status.relayUrl).toBe(DEFAULT_RELAY_URL);
    expect(status.relayUrls).toEqual([DEFAULT_RELAY_URL, 'wss://relay.example/custom']);
    expect(status.endpoints.map((entry) => entry.relayUrl)).toEqual([DEFAULT_RELAY_URL, 'wss://relay.example/custom']);

    const candidates = await service.getPairingCandidates();
    expect(candidates.map((candidate) => candidate.relayUrl)).toEqual([DEFAULT_RELAY_URL, 'wss://relay.example/custom']);
    expect(candidates.every((candidate) => candidate.serverId === 'server-test')).toBe(true);

    // The single-candidate accessor still yields the primary for legacy callers.
    const primary = await service.getPairingCandidate();
    expect(primary.relayUrl).toBe(DEFAULT_RELAY_URL);
  });

  it('replaces the additional endpoints through the owner-gated endpoints route', async () => {
    const isOwnerRequest = vi.fn(async () => true);
    const { service, settings } = createTestRelayService({ isOwnerRequest });
    const app = express();
    service.registerRoutes(app);

    // Seed an enabled relay with one extra endpoint.
    await service.ensureEnabledForPairing('wss://relay.example/custom');

    const response = await request(app)
      .post('/api/yuri/relay/endpoints')
      .send({ relayUrls: ['wss://relay.example/custom?x=1', 'wss://relay2.example/ws'] })
      .expect(200);
    expect(response.body.relayUrls).toEqual([DEFAULT_RELAY_URL, 'wss://relay.example/custom', 'wss://relay2.example/ws']);
    expect(settings.current()).toMatchObject({
      privateRelay: {
        enabled: true,
        relayUrl: DEFAULT_RELAY_URL,
        extraRelayUrls: ['wss://relay.example/custom', 'wss://relay2.example/ws'],
      },
    });
    // Kept endpoint stays live; only the added endpoint starts.
    expect(relayMocks.stops).toEqual([]);
    expect(relayMocks.starts).toEqual([DEFAULT_RELAY_URL, 'wss://relay.example/custom', 'wss://relay2.example/ws']);
  });

  it('stops removed endpoints and refuses non-owner endpoint management', async () => {
    const isOwnerRequest = vi.fn(async () => false);
    const { service, settings } = createTestRelayService({ isOwnerRequest });
    const app = express();
    service.registerRoutes(app);

    await request(app)
      .post('/api/yuri/relay/endpoints')
      .send({ relayUrls: ['wss://relay.example/custom'] })
      .expect(403, { error: 'Only the owner UI session can manage relay endpoints' });
    expect(settings.current()).toEqual({ privateRelay: { relayUrl: DEFAULT_RELAY_URL } });

    // Owner flow: removing an extra endpoint stops its host connection.
    const { service: ownerService } = createTestRelayService({ isOwnerRequest: async () => true });
    const ownerApp = express();
    ownerService.registerRoutes(ownerApp);
    await ownerService.ensureEnabledForPairing('wss://relay.example/custom');
    relayMocks.stops.length = 0;
    await request(ownerApp)
      .post('/api/yuri/relay/endpoints')
      .send({ relayUrls: [] })
      .expect(200);
    expect(relayMocks.stops).toEqual(['wss://relay.example/custom']);
    expect((await ownerService.getStatus()).relayUrls).toEqual([DEFAULT_RELAY_URL]);
  });
});

describe('relay host runtime gate', () => {
  afterEach(() => {
    relayMocks.starts.length = 0;
    relayMocks.stops.length = 0;
    relayMocks.identityReads = 0;
  });

  it('does not start a host, claim, mint identity, or rewrite settings when reconcile runs off host runtime', async () => {
    const write = vi.fn(async (next) => next);
    const { service, settings } = createTestRelayService({
      canHostRelay: false,
      writeSettingsToDisk: write,
      hasRelayDemand: async () => true,
    });

    await service.reconcile();

    expect(relayMocks.starts).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(settings.current()).toEqual({ privateRelay: { relayUrl: DEFAULT_RELAY_URL } });
    await expect(service.getStatus()).resolves.toEqual({
      enabled: false,
      hostAllowed: false,
      state: 'unavailable',
      serverId: null,
      connectedClients: 0,
      lastError: RELAY_HOST_DESKTOP_ONLY_MESSAGE,
    });
    await expect(service.getServerId()).resolves.toBeNull();
    expect(relayMocks.identityReads).toBe(0);
  });

  it('includes the public E2EE trust anchor on host-capable status', async () => {
    const { service } = createTestRelayService();
    await expect(service.getStatus()).resolves.toMatchObject({
      hostAllowed: true,
      serverId: 'server-test',
      hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
    });
  });

  it('refuses relay pairing and enable off host runtime', async () => {
    const { service, settings } = createTestRelayService({ canHostRelay: false });
    const app = express();
    service.registerRoutes(app);

    await expect(service.ensureEnabledForPairing()).rejects.toMatchObject({
      message: RELAY_HOST_DESKTOP_ONLY_MESSAGE,
      statusCode: 403,
    });
    await expect(service.getPairingCandidate()).resolves.toBeNull();

    await request(app)
      .post('/api/yuri/relay/enable')
      .send({})
      .expect(403, { error: RELAY_HOST_DESKTOP_ONLY_MESSAGE });

    await request(app)
      .post('/api/yuri/relay/disable')
      .send({})
      .expect(403, { error: RELAY_HOST_DESKTOP_ONLY_MESSAGE });

    expect(relayMocks.starts).toEqual([]);
    expect(settings.current()).toEqual({ privateRelay: { relayUrl: DEFAULT_RELAY_URL } });
  });

  it('accepts the desktop runtime only in the Electron main process', () => {
    const env = { YURI_RUNTIME: 'desktop' };
    const versions = { electron: '41.10.3' };
    expect(isRelayHostRuntime(env, { type: 'browser', versions })).toBe(true);
    expect(isRelayHostRuntime(env, { type: 'renderer', versions })).toBe(false);
    expect(isRelayHostRuntime(env, { versions })).toBe(false);
  });

  it('does not reconcile or force-claim Relay from a Node launcher sharing desktop settings', async () => {
    vi.stubEnv('YURI_RUNTIME', 'desktop');
    try {
      const relaySettings = { privateRelay: { enabled: true, relayUrl: DEFAULT_RELAY_URL } };
      const settings = createSettingsHarness(relaySettings);
      const hostLock = { tryClaim: vi.fn(), forceClaim: vi.fn(), release: vi.fn() };
      const service = createRelayService({
        crypto: {},
        readSettingsFromDiskMigrated: settings.read,
        writeSettingsToDisk: settings.write,
        getLocalPort: () => 3000,
        hostLock,
        hasRelayDemand: async () => true,
      });
      const app = express();
      service.registerRoutes(app);

      await service.reconcile();
      await expect(service.getServerId()).resolves.toBeNull();
      await expect(service.ensureEnabledForPairing()).rejects.toMatchObject({ statusCode: 403 });
      await request(app).post('/api/yuri/relay/enable').send({}).expect(403);
      await request(app).get('/api/yuri/relay/status').expect(200).expect(({ body }) => {
        expect(body).toMatchObject({ state: 'unavailable', serverId: null });
      });
      expect(hostLock.tryClaim).not.toHaveBeenCalled();
      expect(hostLock.forceClaim).not.toHaveBeenCalled();
      expect(relayMocks.starts).toEqual([]);
      expect(relayMocks.identityReads).toBe(0);
      expect(settings.current()).toEqual(relaySettings);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('defaults canHostRelay from YURI_RUNTIME=ssh-remote', async () => {
    const previous = process.env.YURI_RUNTIME;
    process.env.YURI_RUNTIME = 'ssh-remote';
    try {
      expect(isRelayHostRuntime()).toBe(true);
      const settings = createSettingsHarness();
      const service = createRelayService({
        crypto: {},
        readSettingsFromDiskMigrated: settings.read,
        writeSettingsToDisk: settings.write,
        getLocalPort: () => 3000,
      });
      await service.ensureEnabledForPairing();
      expect(relayMocks.starts).toEqual([DEFAULT_RELAY_URL]);
    } finally {
      if (previous === undefined) delete process.env.YURI_RUNTIME;
      else process.env.YURI_RUNTIME = previous;
    }
  });

  it('keeps an ssh-remote opt-in host running when demand is absent', async () => {
    const previous = process.env.YURI_RUNTIME;
    process.env.YURI_RUNTIME = 'ssh-remote';
    try {
      const settings = createSettingsHarness();
      await settings.write({
        privateRelay: { enabled: true, relayUrl: DEFAULT_RELAY_URL },
      });
      const service = createRelayService({
        crypto: {},
        readSettingsFromDiskMigrated: settings.read,
        writeSettingsToDisk: settings.write,
        getLocalPort: () => 3000,
        hasRelayDemand: async () => false,
      });

      await service.reconcile();

      expect(relayMocks.starts).toEqual([DEFAULT_RELAY_URL]);
      expect(settings.current()).toMatchObject({
        privateRelay: { enabled: true, relayUrl: DEFAULT_RELAY_URL },
      });
    } finally {
      if (previous === undefined) delete process.env.YURI_RUNTIME;
      else process.env.YURI_RUNTIME = previous;
    }
  });

  it('defaults canHostRelay to false when YURI_RUNTIME is not a host runtime', async () => {
    const previous = process.env.YURI_RUNTIME;
    delete process.env.YURI_RUNTIME;
    try {
      expect(isRelayHostRuntime()).toBe(false);
      const settings = createSettingsHarness();
      const service = createRelayService({
        crypto: {},
        readSettingsFromDiskMigrated: settings.read,
        writeSettingsToDisk: settings.write,
        getLocalPort: () => 3000,
      });
      await expect(service.ensureEnabledForPairing()).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(relayMocks.starts).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.YURI_RUNTIME;
      else process.env.YURI_RUNTIME = previous;
    }
  });
});
