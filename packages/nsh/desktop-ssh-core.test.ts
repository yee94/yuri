import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  let currentLocale = 'en';
  const call = vi.fn();
  const on = vi.fn((event: string, fn: (value: unknown) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  });
  const emit = (event: string, payload: unknown) => {
    listeners.get(event)?.forEach(fn => fn(payload));
  };
  const reset = () => {
    call.mockReset();
    on.mockClear();
    listeners.clear();
    currentLocale = 'en';
  };
  const setLocale = (loc: string) => {
    currentLocale = loc;
  };
  const getLocale = () => currentLocale;
  return { call, on, emit, reset, setLocale, getLocale };
});

vi.mock('nsh', () => ({
  host: {
    available: () => true,
    call: mocks.call,
    on: mocks.on,
  },
  platform: { os: 'macos', desktop: true },
  locale: () => mocks.getLocale(),
  localeSettings: () => ({ languages: [mocks.getLocale()] }),
  signal: <T,>(initial: T) => {
    let value = initial;
    const accessor = () => value;
    accessor.set = (next: T) => {
      value = next;
    };
    return accessor;
  },
}));

import { ensureLocaleLoaded } from './i18n';
import {
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_REMOTE_PORT,
  checkSshHostUpdate,
  connectSshHost,
  disconnectSshHost,
  discoverSshConfig,
  draftFromDiscoveryEntry,
  extractSshErrorCode,
  formatSshCommandFromDraft,
  formatSshErrorMessage,
  formatSshTargetSummary,
  formatSshUpdateSummary,
  formatSshVersion,
  getSshLogs,
  getSshStatuses,
  isSshAuthErrorCode,
  isSshBackgroundUpdateBusy,
  isSshPhaseBusy,
  isSshPhaseConnected,
  listSshHosts,
  looksLikeSshCommand,
  normalizeSshBackgroundUpdate,
  normalizeSshHostStatus,
  parseSshCommand,
  removeSshHost,
  resolveSshHostId,
  retrySshHostUpdate,
  saveSshHost,
  sshPhaseLabel,
  sshPhaseLabelKey,
  subscribeSshStatus,
  upgradeSshHost,
  validateSshHostInput,
} from './desktop-ssh-core';

beforeEach(() => {
  mocks.reset();
});

describe('validateSshHostInput', () => {
  test('accepts valid SSH config, trims fields, and applies defaults', () => {
    const res = validateSshHostInput({
      host: '  prod.example.internal  ',
      user: '  ubuntu ',
      port: '2222',
      remotePort: '4567',
      identityFile: '  /Users/Jane Doe/.ssh/id_ed25519  ',
      proxyJump: 'bastion1,admin@bastion2:2200',
      sshConfigAlias: 'prod',
    });

    expect(res).toEqual({
      ok: true,
      value: {
        label: 'prod.example.internal',
        host: 'prod.example.internal',
        user: 'ubuntu',
        port: 2222,
        identityFile: '/Users/Jane Doe/.ssh/id_ed25519',
        proxyJump: 'bastion1,admin@bastion2:2200',
        remotePort: 4567,
        sshConfigAlias: 'prod',
        autoUpgrade: true,
      },
    });
  });

  test('defaults port=22, remotePort=3456, autoUpgrade=true and preserves explicit autoUpgrade=false', () => {
    const defaultsRes = validateSshHostInput({ host: 'dev-box' });
    expect(defaultsRes.ok).toBe(true);
    if (defaultsRes.ok) {
      expect(defaultsRes.value.port).toBe(DEFAULT_SSH_PORT);
      expect(defaultsRes.value.remotePort).toBe(DEFAULT_SSH_REMOTE_PORT);
      expect(defaultsRes.value.autoUpgrade).toBe(true);
    }

    const disabledRes = validateSshHostInput({
      host: 'dev-box',
      label: 'Dev Box',
      autoUpgrade: false,
    });
    expect(disabledRes.ok).toBe(true);
    if (disabledRes.ok) {
      expect(disabledRes.value.label).toBe('Dev Box');
      expect(disabledRes.value.autoUpgrade).toBe(false);
    }
  });

  test('rejects missing or blank host', () => {
    expect(validateSshHostInput({ host: '' })).toMatchObject({ ok: false, code: 'host_required', field: 'host' });
    expect(validateSshHostInput({ host: '   ' })).toMatchObject({ ok: false, code: 'host_required', field: 'host' });
  });

  test('blocks SSH option injection via leading dash in host, user, proxyJump, identityFile, and alias', () => {
    expect(validateSshHostInput({ host: '-oProxyCommand=id' })).toMatchObject({
      ok: false,
      code: 'host_option_injection',
    });
    expect(validateSshHostInput({ host: 'srv', user: '-oStrictHostKeyChecking=no' })).toMatchObject({
      ok: false,
      code: 'user_option_injection',
    });
    expect(validateSshHostInput({ host: 'srv', proxyJump: '-Jevil' })).toMatchObject({
      ok: false,
      code: 'proxy_jump_option_injection',
    });
    expect(validateSshHostInput({ host: 'srv', proxyJump: 'bastion,-oProxyCommand=sh' })).toMatchObject({
      ok: false,
      code: 'proxy_jump_option_injection',
    });
    expect(validateSshHostInput({ host: 'srv', identityFile: '-i/tmp/key' })).toMatchObject({
      ok: false,
      code: 'identity_file_invalid',
    });
    expect(validateSshHostInput({ host: 'srv', sshConfigAlias: '-alias' })).toMatchObject({
      ok: false,
      code: 'alias_invalid',
    });
  });

  test('rejects whitespace, newlines, and control characters in SSH fields', () => {
    expect(validateSshHostInput({ host: 'a b' })).toMatchObject({ ok: false, code: 'host_invalid' });
    expect(validateSshHostInput({ host: 'srv\nHost *' })).toMatchObject({ ok: false, code: 'host_invalid' });
    expect(validateSshHostInput({ host: 'srv\r' })).toMatchObject({ ok: false, code: 'host_invalid' });
    expect(validateSshHostInput({ host: 'srv\0' })).toMatchObject({ ok: false, code: 'host_invalid' });
    expect(validateSshHostInput({ host: 'srv', user: 'root user' })).toMatchObject({ ok: false, code: 'user_invalid' });
    expect(validateSshHostInput({ host: 'srv', proxyJump: 'jump1 jump2' })).toMatchObject({
      ok: false,
      code: 'proxy_jump_invalid',
    });
    expect(validateSshHostInput({ host: 'srv', proxyJump: 'jump1,,jump2' })).toMatchObject({
      ok: false,
      code: 'proxy_jump_invalid',
    });
    expect(validateSshHostInput({ host: 'srv', identityFile: '/tmp/key\nnext' })).toMatchObject({
      ok: false,
      code: 'identity_file_invalid',
    });
    expect(validateSshHostInput({ host: 'srv', label: 'bad\nlabel' })).toMatchObject({
      ok: false,
      code: 'label_invalid',
    });
  });

  test('validates port and remotePort bounds strictly (1..65535)', () => {
    expect(validateSshHostInput({ host: 'srv', port: 1, remotePort: 65535 })).toMatchObject({
      ok: true,
      value: { port: 1, remotePort: 65535 },
    });

    for (const badPort of [0, -1, 65536, 22.5, '0', '65536', '22abc', '1e2', '-22', Number.NaN]) {
      expect(validateSshHostInput({ host: 'srv', port: badPort as never })).toMatchObject({
        ok: false,
        code: 'port_invalid',
      });
      expect(validateSshHostInput({ host: 'srv', remotePort: badPort as never })).toMatchObject({
        ok: false,
        code: 'remote_port_invalid',
      });
    }
  });

  test('forbids any relay configuration on SSH hosts', () => {
    for (const payload of [
      { host: 'srv', relay: { url: 'wss://relay.example.com' } },
      { host: 'srv', relayUrl: 'wss://relay.example.com' },
      { host: 'srv', useRelay: true },
      { host: 'srv', viaRelay: true },
      { host: 'srv', transport: 'relay' },
    ]) {
      expect(validateSshHostInput(payload)).toMatchObject({
        ok: false,
        code: 'ssh_relay_forbidden',
        field: 'relay',
      });
    }
  });
});

describe('formatters and phase helpers', () => {
  test('formatSshTargetSummary formats user@host:port -> :remotePort including IPv6 and defaults', () => {
    expect(
      formatSshTargetSummary({ host: 'prod.internal', user: 'deploy', port: 2222, remotePort: 4000 }),
    ).toBe('deploy@prod.internal:2222 -> :4000');

    expect(formatSshTargetSummary({ host: 'dev-alias' })).toBe('dev-alias:22 -> :3456');

    expect(formatSshTargetSummary({ host: 'fe80::1', user: 'root', port: 22, remotePort: 3456 })).toBe(
      'root@[fe80::1]:22 -> :3456',
    );
  });

  test('phase helpers identify busy/connected states and resolve existing i18n keys', () => {
    expect(isSshPhaseBusy('connecting')).toBe(true);
    expect(isSshPhaseBusy('bootstrapping')).toBe(true);
    expect(isSshPhaseBusy('tunneling')).toBe(true);
    expect(isSshPhaseBusy('probing')).toBe(true);
    expect(isSshPhaseBusy('connected')).toBe(false);
    expect(isSshPhaseBusy('disconnected')).toBe(false);
    expect(isSshPhaseBusy('error')).toBe(false);

    expect(isSshPhaseConnected('connected')).toBe(true);
    expect(isSshPhaseConnected('probing')).toBe(false);

    expect(sshPhaseLabelKey('disconnected')).toBe('assistants.channels.status.disconnected');
    expect(sshPhaseLabelKey('connecting')).toBe('desktopHostSwitcher.sshPhase.connectingSsh');
    expect(sshPhaseLabelKey('bootstrapping')).toBe('desktopHostSwitcher.sshPhase.startingServer');
    expect(sshPhaseLabelKey('tunneling')).toBe('desktopHostSwitcher.sshPhase.forwardingPorts');
    expect(sshPhaseLabelKey('probing')).toBe('desktopHostSwitcher.sshPhase.probingRemote');
    expect(sshPhaseLabelKey('connected')).toBe('desktopHostSwitcher.status.connected');
    expect(sshPhaseLabelKey('error')).toBe('desktopHostSwitcher.sshPhase.error');

    expect(sshPhaseLabel('connected')).toBe('Connected');
    expect(sshPhaseLabel('bootstrapping')).toBe('Starting server');
    expect(sshPhaseLabel('tunneling')).toBe('Forwarding ports');

    expect(resolveSshHostId('ssh:devbox')).toBe('devbox');
    expect(resolveSshHostId({ id: 'ssh:devbox', sshHostId: 'explicit-box' })).toBe('explicit-box');
    expect(resolveSshHostId({ id: 'ssh:devbox' })).toBe('devbox');
    expect(resolveSshHostId({ id: 'local' })).toBeNull();
    expect(resolveSshHostId(null)).toBeNull();
  });

  test('formatSshUpdateSummary formats versions, available updates, progress, and failures', () => {
    expect(formatSshVersion('0.4.2')).toBe('v0.4.2');
    expect(formatSshVersion('v0.4.2')).toBe('v0.4.2');
    expect(formatSshUpdateSummary(undefined)).toBe('');

    expect(
      formatSshUpdateSummary({
        id: 'h1',
        phase: 'connected',
        remoteVersion: '0.4.1',
        updatedAt: 1,
      }),
    ).toBe('v0.4.1');

    expect(
      formatSshUpdateSummary({
        id: 'h1',
        phase: 'connected',
        remoteVersion: '0.4.1',
        targetVersion: '0.4.2',
        updateAvailable: true,
        updatedAt: 1,
      }),
    ).toBe('v0.4.1 · Update available (v0.4.2)');

    expect(
      formatSshUpdateSummary({
        id: 'h1',
        phase: 'connected',
        remoteVersion: '0.4.1',
        backgroundUpdate: { state: 'checking', from: '0.4.1' },
        updatedAt: 1,
      }),
    ).toBe('v0.4.1 · Checking remote update');

    expect(
      formatSshUpdateSummary({
        id: 'h1',
        phase: 'connected',
        backgroundUpdate: {
          state: 'running',
          from: '0.4.1',
          to: '0.4.2',
          method: 'portable',
          progress: 64.4,
        },
        updatedAt: 1,
      }),
    ).toBe('Upgrading remote v0.4.1 -> v0.4.2 64%');

    expect(
      formatSshUpdateSummary({
        id: 'h1',
        phase: 'connected',
        backgroundUpdate: { state: 'restarting', to: '0.4.2' },
        updatedAt: 1,
      }),
    ).toBe('Restarting remote service (v0.4.2)');

    expect(
      formatSshUpdateSummary({
        id: 'h1',
        phase: 'connected',
        backgroundUpdate: { state: 'succeeded', to: '0.4.2' },
        updatedAt: 1,
      }),
    ).toBe('Upgraded to v0.4.2');

    expect(
      formatSshUpdateSummary({
        id: 'h1',
        phase: 'connected',
        backgroundUpdate: { state: 'failed', error: 'checksum mismatch' },
        updatedAt: 1,
      }),
    ).toBe('Remote upgrade failed: checksum mismatch');

    expect(isSshBackgroundUpdateBusy({ state: 'checking' })).toBe(true);
    expect(isSshBackgroundUpdateBusy({ state: 'running' })).toBe(true);
    expect(isSshBackgroundUpdateBusy({ state: 'restarting' })).toBe(true);
    expect(isSshBackgroundUpdateBusy({ state: 'succeeded' })).toBe(false);
    expect(isSshBackgroundUpdateBusy({ state: 'failed' })).toBe(false);
  });

  test('draftFromDiscoveryEntry prefills alias, connection fields, and autoUpgrade=true', () => {
    expect(
      draftFromDiscoveryEntry({
        alias: 'gpu-box',
        hostName: '10.1.2.3',
        user: 'ml',
        port: 2202,
        identityFile: '~/.ssh/id_gpu',
        proxyJump: 'jump',
      }),
    ).toEqual({
      label: 'gpu-box',
      host: 'gpu-box',
      user: 'ml',
      port: 2202,
      identityFile: '~/.ssh/id_gpu',
      proxyJump: 'jump',
      remotePort: DEFAULT_SSH_REMOTE_PORT,
      sshConfigAlias: 'gpu-box',
      autoUpgrade: true,
    });
  });
});

describe('bridge wrappers and status subscriptions', () => {
  test('listSshHosts distinguishes a missing inventory from an empty inventory', async () => {
    mocks.call.mockResolvedValueOnce({}).mockResolvedValueOnce({ hosts: [] });
    await expect(listSshHosts()).rejects.toThrow('invalid_ssh_host_list');
    expect((await listSshHosts()).hosts).toEqual([]);
  });

  test('listSshHosts and discoverSshConfig normalize bridge responses', async () => {
    mocks.call.mockResolvedValueOnce({
      hosts: [
        { id: 'h1', label: 'Prod', host: 'prod.internal', user: 'ops', port: 22, remotePort: 3456, createdAt: 10, updatedAt: 20 },
        { id: '', host: 'invalid' },
      ],
      statuses: {
        h1: {
          id: 'h1',
          phase: 'connected',
          localPort: 51234,
          remoteVersion: '0.4.2',
          backgroundUpdate: { state: 'running', from: '0.4.1', to: '0.4.2', method: 'host-update', progress: 120 },
          updatedAt: 30,
        },
      },
    });

    const listed = await listSshHosts();
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.list', {});
    expect(listed.hosts).toHaveLength(1);
    expect(listed.hosts[0]).toMatchObject({ id: 'h1', autoUpgrade: true });
    expect(listed.statuses.h1).toEqual({
      id: 'h1',
      phase: 'connected',
      localPort: 51234,
      localUrl: 'http://127.0.0.1:51234',
      remoteVersion: '0.4.2',
      backgroundUpdate: {
        state: 'running',
        from: '0.4.1',
        to: '0.4.2',
        method: 'host-update',
        progress: 100,
      },
      updatedAt: 30,
    });

    mocks.call.mockResolvedValueOnce({
      entries: [
        { alias: 'dev', hostName: '10.0.0.5', user: 'alice', port: 2222 },
        { alias: '-bad-option', hostName: '10.0.0.6' },
      ],
    });
    const discovered = await discoverSshConfig();
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.discoverConfig', {});
    expect(discovered).toEqual([{ alias: 'dev', hostName: '10.0.0.5', user: 'alice', port: 2222 }]);
  });

  test('saveSshHost rejects invalid or relay payloads before calling native bridge', async () => {
    await expect(saveSshHost({ host: '-oProxyCommand=id' })).rejects.toThrow('host_option_injection');
    await expect(
      saveSshHost({ host: 'srv', relay: 'wss://relay.invalid' } as never),
    ).rejects.toThrow('ssh_relay_forbidden');
    expect(mocks.call).not.toHaveBeenCalled();

    mocks.call.mockResolvedValueOnce({
      host: { id: 'h2', label: 'Staging', host: 'staging.internal', port: 22, remotePort: 3456, autoUpgrade: false, createdAt: 1, updatedAt: 2 },
      hosts: [{ id: 'h2', label: 'Staging', host: 'staging.internal', port: 22, remotePort: 3456, autoUpgrade: false, createdAt: 1, updatedAt: 2 }],
    });

    const saved = await saveSshHost({
      label: 'Staging',
      host: 'staging.internal',
      autoUpgrade: false,
    });
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.save', {
      host: {
        label: 'Staging',
        host: 'staging.internal',
        port: 22,
        remotePort: 3456,
        autoUpgrade: false,
      },
    });
    expect(saved.host.id).toBe('h2');
    expect(saved.host.autoUpgrade).toBe(false);
  });

  test('connectSshHost, disconnectSshHost, removeSshHost, getSshStatuses, and getSshLogs invoke exact bridge methods', async () => {
    mocks.call.mockResolvedValueOnce({
      status: { id: 'h1', phase: 'connected', localPort: 44100, updatedAt: 100 },
      connection: { id: 'ssh:h1', url: 'http://127.0.0.1:44100' },
      runtimeScope: { hostID: 'ssh:h1', lease: 'lease-1' },
    });

    const connected = await connectSshHost('h1', { password: 'once', select: false });
    expect(mocks.call).toHaveBeenCalledWith(
      'desktop.ssh.connect',
      { id: 'h1', password: 'once', select: false },
      { timeout: 60_000 },
    );
    expect(connected.connectionId).toBe('ssh:h1');
    expect(connected.status.localUrl).toBe('http://127.0.0.1:44100');

    mocks.call.mockResolvedValueOnce({
      status: { id: 'h1', phase: 'connected', localPort: 44100, updatedAt: 100 },
      connection: { id: 'ssh:h1', url: 'http://127.0.0.1:44100' },
    });
    await connectSshHost('h1', { select: false, reuseIfConnected: true, timeoutMs: 120_000 });
    expect(mocks.call).toHaveBeenCalledWith(
      'desktop.ssh.connect',
      { id: 'h1', select: false, reuseIfConnected: true },
      { timeout: 120_000 },
    );

    mocks.call.mockResolvedValueOnce({
      status: { id: 'h1', phase: 'disconnected', updatedAt: 101 },
    });
    const disconnected = await disconnectSshHost('h1');
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.disconnect', { id: 'h1' });
    expect(disconnected.status.phase).toBe('disconnected');

    mocks.call.mockResolvedValueOnce({
      statuses: { h1: { id: 'h1', phase: 'disconnected', updatedAt: 102 } },
    });
    const statuses = await getSshStatuses('h1');
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.status', { id: 'h1' });
    expect(statuses.h1?.phase).toBe('disconnected');

    mocks.call.mockResolvedValueOnce({ lines: ['tunnel listening on 127.0.0.1:44100', 42, 'probe ok'] });
    const logs = await getSshLogs('h1');
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.logs', { id: 'h1' });
    expect(logs).toEqual(['tunnel listening on 127.0.0.1:44100', 'probe ok']);

    mocks.call.mockResolvedValueOnce({ hosts: [] });
    const removed = await removeSshHost('h1');
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.remove', { id: 'h1' });
    expect(removed.hosts).toEqual([]);
  });

  test('checkSshHostUpdate, upgradeSshHost, and retrySshHostUpdate call update bridge endpoints and normalize results', async () => {
    mocks.call.mockResolvedValueOnce({
      status: {
        id: 'h1',
        phase: 'connected',
        remoteVersion: '0.4.1',
        targetVersion: '0.4.2',
        updateAvailable: true,
        updatedAt: 200,
      },
      remoteVersion: '0.4.1',
      targetVersion: '0.4.2',
      updateAvailable: true,
      method: 'portable',
      supported: true,
    });

    const checked = await checkSshHostUpdate('h1', 'beta');
    expect(mocks.call).toHaveBeenCalledWith(
      'desktop.ssh.checkUpdate',
      { id: 'h1', channel: 'beta' },
      { timeout: 30_000 },
    );
    expect(checked).toMatchObject({
      remoteVersion: '0.4.1',
      targetVersion: '0.4.2',
      updateAvailable: true,
      method: 'portable',
      supported: true,
    });

    mocks.call.mockResolvedValueOnce({
      status: {
        id: 'h1',
        phase: 'connected',
        backgroundUpdate: { state: 'running', from: '0.4.1', to: '0.4.2', method: 'portable', progress: 15 },
        updatedAt: 201,
      },
    });
    const upgraded = await upgradeSshHost('h1', { targetVersion: '0.4.2', channel: 'stable' });
    expect(mocks.call).toHaveBeenCalledWith(
      'desktop.ssh.upgrade',
      { id: 'h1', targetVersion: '0.4.2', channel: 'stable' },
      { timeout: 30_000 },
    );
    expect(upgraded.status.backgroundUpdate).toEqual({
      state: 'running',
      from: '0.4.1',
      to: '0.4.2',
      method: 'portable',
      progress: 15,
    });

    await expect(upgradeSshHost('h1', { targetVersion: '-evil' })).rejects.toThrow('invalid_target_version');

    mocks.call.mockResolvedValueOnce({
      status: {
        id: 'h1',
        phase: 'connected',
        backgroundUpdate: { state: 'checking', from: '0.4.1', to: '0.4.2' },
        updatedAt: 202,
      },
    });
    const retried = await retrySshHostUpdate('h1');
    expect(mocks.call).toHaveBeenCalledWith('desktop.ssh.retryUpdate', { id: 'h1' }, { timeout: 30_000 });
    expect(retried.status.backgroundUpdate?.state).toBe('checking');
  });

  test('subscribeSshStatus parses direct and wrapped desktop.ssh.status events including backgroundUpdate normalization', () => {
    const received: unknown[] = [];
    const unsubscribe = subscribeSshStatus(status => received.push(status));

    // Direct payload with backgroundUpdate
    mocks.emit('desktop.ssh.status', {
      id: 'h1',
      phase: 'connected',
      localPort: 50001,
      remoteVersion: '0.4.1',
      targetVersion: '0.4.2',
      updateAvailable: true,
      backgroundUpdate: {
        state: 'running',
        from: '0.4.1',
        to: '0.4.2',
        method: 'npm',
        progress: 42,
      },
      updatedAt: 300,
    });

    // Wrapped payload with invalid method & out-of-range progress clamped
    mocks.emit('desktop.ssh.status', {
      status: {
        id: 'h2',
        phase: 'unknown-phase',
        backgroundUpdate: {
          state: 'failed',
          method: 'unsupported-method',
          progress: -10,
          error: 'network timeout',
        },
        updatedAt: 301,
      },
    });

    // Malformed payload without id is ignored
    mocks.emit('desktop.ssh.status', { phase: 'connected' });

    expect(received).toEqual([
      {
        id: 'h1',
        phase: 'connected',
        localPort: 50001,
        localUrl: 'http://127.0.0.1:50001',
        remoteVersion: '0.4.1',
        targetVersion: '0.4.2',
        updateAvailable: true,
        backgroundUpdate: {
          state: 'running',
          from: '0.4.1',
          to: '0.4.2',
          method: 'npm',
          progress: 42,
        },
        updatedAt: 300,
      },
      {
        id: 'h2',
        phase: 'disconnected',
        backgroundUpdate: {
          state: 'failed',
          progress: 0,
          error: 'network timeout',
        },
        updatedAt: 301,
      },
    ]);

    unsubscribe();
    mocks.emit('desktop.ssh.status', { id: 'h3', phase: 'connected', updatedAt: 302 });
    expect(received).toHaveLength(2);
  });

  test('normalizeSshBackgroundUpdate and normalizeSshHostStatus ignore invalid state shapes cleanly', () => {
    expect(normalizeSshBackgroundUpdate({ state: 'bogus' })).toBeUndefined();
    expect(normalizeSshBackgroundUpdate(null)).toBeUndefined();
    expect(normalizeSshHostStatus({ id: '' })).toBeNull();
  });

  test('formatSshErrorMessage maps internal error codes to localized copy without leaking raw codes', async () => {
    expect(extractSshErrorCode(new Error('auth_required'))).toBe('auth_required');
    expect(extractSshErrorCode('  unlock_failed ')).toBe('unlock_failed');
    expect(isSshAuthErrorCode('auth_required')).toBe(true);
    expect(isSshAuthErrorCode('unlock_failed')).toBe(true);
    expect(isSshAuthErrorCode('ssh_tunnel_timeout')).toBe(false);

    mocks.setLocale('zh-CN');
    await ensureLocaleLoaded('zh-CN');
    expect(formatSshErrorMessage('auth_required')).toBe('该服务器需要密码或客户端令牌。');
    expect(formatSshErrorMessage('unlock_failed')).toBe('无法解锁该服务器。请检查密码。');
    expect(formatSshErrorMessage('ssh_tunnel_timeout')).toBe('SSH 连接超时');
    expect(formatSshErrorMessage('ssh_health_probe_failed')).toBe('远程 Yuri 服务没有启动');
    expect(formatSshErrorMessage('ssh_process_exited_255')).toBe('无法连接到 SSH 主机');
    expect(formatSshErrorMessage('some_internal_raw_code')).toBe('连接实例失败');

    mocks.setLocale('en');
    expect(formatSshErrorMessage('auth_required')).toBe('This server needs a password or client token.');
    expect(formatSshErrorMessage('unlock_failed')).toBe('Could not unlock that server. Check the password.');
    expect(formatSshErrorMessage('some_internal_raw_code')).toBe('Failed to connect instance');
  });
});

describe('parseSshCommand and formatSshCommandFromDraft', () => {
  test('parses standard one-line ssh commands including trailing and leading -p/-i/-J/-l flags', () => {
    expect(parseSshCommand('ssh alice@dev-host.example -p 36000')).toEqual({
      ok: true,
      value: {
        host: 'dev-host.example',
        user: 'alice',
        port: 36000,
      },
    });

    expect(parseSshCommand('ssh -p 36000 alice@dev-host.example')).toEqual({
      ok: true,
      value: {
        host: 'dev-host.example',
        user: 'alice',
        port: 36000,
      },
    });

    expect(
      parseSshCommand(
        'ssh -p36000 -i "~/.ssh/my key" -J jump1,admin@jump2:2200 -l bob dev-host.example',
      ),
    ).toEqual({
      ok: true,
      value: {
        host: 'dev-host.example',
        user: 'bob',
        port: 36000,
        identityFile: '~/.ssh/my key',
        proxyJump: 'jump1,admin@jump2:2200',
      },
    });

    expect(parseSshCommand('$ ssh -Atv -o ServerAliveInterval=60 -o Port=2222 alice@10.0.0.12\n')).toEqual({
      ok: true,
      value: {
        host: '10.0.0.12',
        user: 'alice',
        port: 2222,
      },
    });
  });

  test('parses ssh:// URLs, host:port, IPv6, and ~/.ssh/config aliases', () => {
    expect(parseSshCommand('ssh://alice@10.0.0.12:2222')).toEqual({
      ok: true,
      value: { host: '10.0.0.12', user: 'alice', port: 2222 },
    });

    expect(parseSshCommand('ssh alice@10.0.0.12:36000')).toEqual({
      ok: true,
      value: { host: '10.0.0.12', user: 'alice', port: 36000 },
    });

    expect(parseSshCommand('ssh root@[fe80::1]:2222')).toEqual({
      ok: true,
      value: { host: 'fe80::1', user: 'root', port: 2222 },
    });

    expect(parseSshCommand('ssh dev-alias')).toEqual({
      ok: true,
      value: { host: 'dev-alias' },
    });

    expect(parseSshCommand('dev-alias')).toEqual({
      ok: true,
      value: { host: 'dev-alias' },
    });
  });

  test('rejects invalid syntax, option injection, unsupported options, and remote commands', () => {
    expect(parseSshCommand('')).toMatchObject({ ok: false, code: 'command_required' });
    expect(parseSshCommand('ssh')).toMatchObject({ ok: false, code: 'host_required' });
    expect(parseSshCommand('ssh alice@host -p')).toMatchObject({ ok: false, code: 'command_missing_option_value' });
    expect(parseSshCommand('ssh alice@host -p 70000')).toMatchObject({ ok: false, code: 'port_invalid' });
    expect(parseSshCommand('ssh -i "~/.ssh/key alice@host')).toMatchObject({ ok: false, code: 'command_unterminated_quote' });
    expect(parseSshCommand('ssh alice@host uname -a')).toMatchObject({ ok: false, code: 'command_extra_arguments' });
    expect(parseSshCommand('ssh -o ProxyCommand=evil alice@host')).toMatchObject({ ok: false, code: 'command_unsupported_option' });
    expect(parseSshCommand('ssh -L 8080:127.0.0.1:80 alice@host')).toMatchObject({ ok: false, code: 'command_unsupported_option' });
    expect(parseSshCommand('ssh -- -oProxyCommand=id')).toMatchObject({ ok: false, code: 'host_option_injection' });
    expect(parseSshCommand('ssh alice@host\nwhoami')).toMatchObject({ ok: false, code: 'command_invalid' });
    expect(parseSshCommand('ssh://alice@host/cmd')).toMatchObject({ ok: false, code: 'host_invalid' });
  });

  test('formatSshCommandFromDraft round-trips cleanly with parseSshCommand and detects command pastes', () => {
    const formatted = formatSshCommandFromDraft({
      host: 'dev-host.example',
      user: 'alice',
      port: '36000',
      identityFile: '/Users/Jane Doe/.ssh/id_ed25519',
      proxyJump: 'bastion.internal',
    });
    expect(formatted).toBe(
      'ssh alice@dev-host.example -p 36000 -i "/Users/Jane Doe/.ssh/id_ed25519" -J bastion.internal',
    );
    expect(parseSshCommand(formatted)).toEqual({
      ok: true,
      value: {
        host: 'dev-host.example',
        user: 'alice',
        port: 36000,
        identityFile: '/Users/Jane Doe/.ssh/id_ed25519',
        proxyJump: 'bastion.internal',
      },
    });

    expect(formatSshCommandFromDraft({ host: 'dev-box', port: 22 })).toBe('ssh dev-box');
    expect(formatSshCommandFromDraft({ host: '' })).toBe('');

    expect(looksLikeSshCommand('ssh alice@host -p 36000')).toBe(true);
    expect(looksLikeSshCommand('alice@host')).toBe(true);
    expect(looksLikeSshCommand('10.0.0.12:36000')).toBe(true);
    expect(looksLikeSshCommand('dev-box')).toBe(false);
  });
});
