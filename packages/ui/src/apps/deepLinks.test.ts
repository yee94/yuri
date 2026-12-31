import { describe, expect, test } from 'vitest';

import { buildDeepLink, parseDeepLink } from './deepLinks';

const login = { issuerId: 'a'.repeat(64), ticket: 'b'.repeat(64) };
const link = `yuri://login?issuer=${login.issuerId}&ticket=${login.ticket}`;

describe('parseDeepLink (OpenCode-aligned)', () => {
  test('allows historical schemes for navigation only', () => {
    for (const scheme of ['openchamber', 'openchambery']) {
      expect(parseDeepLink(link.replace('yuri:', `${scheme}:`))).toBeNull();
      expect(parseDeepLink(`${scheme}://connect?v=1&token=secret`)).toBeNull();
      expect(parseDeepLink(`${scheme}://session/session_1`)).toEqual(parseDeepLink('yuri://session/session_1'));
      for (const route of ['new-session?directory=%2Frepo&prompt=hello%20world', 'open-project?directory=%2Frepo', 'settings/appearance', 'assistant/asst_1']) {
        const intent = parseDeepLink(`${scheme}://${route}`);
        expect(intent).toEqual(parseDeepLink(`yuri://${route}`));
        expect(intent && buildDeepLink(intent)).toMatch(/^yuri:\/\//);
      }
      expect(parseDeepLink(`${scheme}://unknown-route`)).toBeNull();
    }
  });
  test('accepts only a bounded Tandem login with an issuer and one ticket', () => {
    expect(parseDeepLink(link)).toEqual({ type: 'login', login });
    expect(parseDeepLink(`yuri://login?ticket=${login.ticket}&issuer=${login.issuerId}`)).toEqual({ type: 'login', login });
    for (const raw of [link + '#', link + '&ticket=' + login.ticket, link + '&directoryUrl=https://invalid.test',
      link + '\n', link.slice(0, -1), link.replace('login', 'user@login'), link.replace('login', 'login/path'),
      link.replace('login', 'login:42'), link.replace('issuer', '%69ssuer'), link.replace('ticket', 'issuer'),
      link.replace(login.ticket, 'x'.repeat(64)), link.replace('login', 'connect')]) expect(parseDeepLink(raw)).toBeNull();
  });

  test('rejects malformed and legacy connect links', () => {
    expect(parseDeepLink('yuri://connect?v=2&p=not-json')).toBeNull();
    expect(parseDeepLink('yuri://connect?v=1&server=https%3A%2F%2Fexample.com&token=secret')).toBeNull();
  });

  test('parses assistant conversation links', () => {
    expect(parseDeepLink('yuri://assistant/asst_1')).toEqual({
      type: 'assistant',
      assistantId: 'asst_1',
    });
    expect(parseDeepLink('yuri://assistant')).toBeNull();
  });

  test('parses new-session with directory query like OpenCode', () => {
    expect(parseDeepLink('yuri://new-session?directory=/tmp/demo')).toEqual({
      type: 'new-session',
      directory: '/tmp/demo',
      projectId: undefined,
      agent: undefined,
      model: undefined,
      prompt: undefined,
    });
  });

  test('parses new-session with optional prompt', () => {
    expect(parseDeepLink('yuri://new-session?directory=/tmp/demo&prompt=hello%20world')).toEqual({
      type: 'new-session',
      directory: '/tmp/demo',
      projectId: undefined,
      agent: undefined,
      model: undefined,
      prompt: 'hello world',
    });
  });

  test('accepts legacy dir= and CodeX-style path= aliases', () => {
    const legacy = parseDeepLink('yuri://new-session?dir=/legacy');
    expect(legacy?.type === 'new-session' ? legacy.directory : undefined).toBe('/legacy');
    const codexStyle = parseDeepLink('yuri://new-session?path=/codex');
    expect(codexStyle?.type === 'new-session' ? codexStyle.directory : undefined).toBe('/codex');
  });

  test('parses open-project?directory= like OpenCode', () => {
    expect(parseDeepLink('yuri://open-project?directory=/tmp/demo')).toEqual({
      type: 'open-project',
      directory: '/tmp/demo',
    });
  });

  test('parses legacy project/<path> form', () => {
    expect(parseDeepLink('yuri://project/%2Ftmp%2Fdemo')).toEqual({
      type: 'open-project',
      directory: '/tmp/demo',
    });
  });

  test('ignores open-project without a directory', () => {
    expect(parseDeepLink('yuri://open-project')).toBeNull();
    expect(parseDeepLink('yuri://open-project?directory=')).toBeNull();
  });
});

describe('buildDeepLink (OpenCode-aligned)', () => {
  test('encodes a canonical login URL and refuses malformed credentials', () => {
    expect(buildDeepLink({ type: 'login', login })).toBe(link);
    expect(() => buildDeepLink({ type: 'login', login: { ...login, ticket: 'bad' } })).toThrow();
  });

  test('emits assistant/<id>', () => {
    expect(buildDeepLink({ type: 'assistant', assistantId: 'asst_1' })).toBe('yuri://assistant/asst_1');
  });

  test('emits new-session?directory= for external openers', () => {
    expect(buildDeepLink({ type: 'new-session', directory: '/tmp/demo', prompt: 'ship it' })).toBe(
      'yuri://new-session?directory=%2Ftmp%2Fdemo&prompt=ship+it',
    );
  });

  test('emits open-project?directory=', () => {
    expect(buildDeepLink({ type: 'open-project', directory: '/tmp/demo' })).toBe(
      'yuri://open-project?directory=%2Ftmp%2Fdemo',
    );
  });
});
