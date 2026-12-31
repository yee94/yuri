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
  discoverSshConfig,
  draftFromDiscoveryEntry,
  extractSshErrorCode,
  formatSshCommandFromDraft,
  formatSshErrorMessage,
  formatSshTargetSummary,
  formatSshUpdateSummary,
  formatSshVersion,
  isSshAuthErrorCode,
  isSshBackgroundUpdateBusy,
  isSshPhaseBusy,
  isSshPhaseConnected,
  looksLikeSshCommand,
  normalizeSshBackgroundUpdate,
  normalizeSshHostStatus,
  parseSshCommand,
  resolveSshHostId,
  sshPhaseLabel,
  sshPhaseLabelKey,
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

describe('SSH input and error handling', () => {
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
