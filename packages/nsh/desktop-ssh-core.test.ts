import { describe, expect, test } from 'vitest';
import { parseSshCommand } from './desktop-ssh-core';

describe('parseSshCommand for one-time deployment', () => {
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
});
