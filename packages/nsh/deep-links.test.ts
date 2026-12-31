import { describe, expect, it, vi } from 'vitest';
import { buildDeepLink } from '../ui/src/apps/deepLinks';
import { formatTandemLogin } from '../ui/src/lib/tandemLogin';
import { deepLinkSettingsPage, nativeLoginLink, parseNativeDeepLink, resolveDeepLinkTarget } from './deep-links';

const ISSUER = 'a'.repeat(64);
const TICKET = 'b'.repeat(64);

describe('NSH external deep links', () => {
  it('accepts the Yuri vocabulary and receive-only aliases', () => {
    for (const scheme of ['yuri', 'openchamber', 'openchambery']) {
      expect(parseNativeDeepLink(`${scheme}://session/ses_1?dir=%2Frepo%20one`)).toEqual({ type: 'session', sessionId: 'ses_1', directory: '/repo one' });
      expect(parseNativeDeepLink(`${scheme}://new?path=%2Frepo&prompt=hello%20world`)).toMatchObject({ type: 'new-session', directory: '/repo', prompt: 'hello world' });
      if (scheme !== 'yuri') {
        expect(nativeLoginLink(`${scheme}://login?issuer=${ISSUER}&ticket=${TICKET}`)).toBeNull();
      }
    }
    expect(parseNativeDeepLink('yuri://project/%2Frepo')).toEqual({ type: 'open-project', directory: '/repo' });
    expect(parseNativeDeepLink('yuri://changes/src/app.ts?staged=true')).toEqual({ type: 'changes', path: 'src/app.ts', staged: true });
    const diff = { type: 'changes', path: 'src/有空格 #1.ts', staged: true } as const;
    expect(parseNativeDeepLink(buildDeepLink(diff))).toEqual(diff);
    expect(parseNativeDeepLink('yuri://view/instances')).toEqual({ type: 'view', target: 'instances' });
    expect(parseNativeDeepLink('yuri://sessions?filter=attention')).toEqual({ type: 'sessions', filter: 'attention' });
    expect(deepLinkSettingsPage('providers')).toBe('providers');
    expect(deepLinkSettingsPage('global-config')).toBe('opencode');
    expect(deepLinkSettingsPage('appearance')).toBe('general');
    expect(deepLinkSettingsPage('notifications')).toBe('notifications');
    expect(deepLinkSettingsPage('voice')).toBe('voice');
    expect(deepLinkSettingsPage('sessions')).toBe('summary-ai');
    expect(deepLinkSettingsPage('assistants')).toBe('assistants');
    expect(deepLinkSettingsPage('skills')).toBeUndefined();
    expect(parseNativeDeepLink('yuri-nsh://session/ses_1')).toBeNull();
    expect(parseNativeDeepLink('https://example.invalid/session/ses_1')).toBeNull();
    expect(parseNativeDeepLink(`yuri://new?prompt=${'a'.repeat(16384)}`)).toBeNull();
  });

  it('parses only strict yuri://login links and rejects legacy connect, aliases, duplicates, and plain URLs', () => {
    const login = { issuerId: ISSUER, ticket: TICKET };
    const canonical = formatTandemLogin(login);
    expect(parseNativeDeepLink(canonical)).toEqual({ type: 'login', login });
    expect(nativeLoginLink(canonical)).toEqual(login);
    expect(nativeLoginLink(`yuri://login?ticket=${TICKET}&issuer=${ISSUER}`)).toEqual(login);
    expect(buildDeepLink({ type: 'login', login })).toBe(canonical);

    const rejected = [
      `yuri-nsh://login?issuer=${ISSUER}&ticket=${TICKET}`,
      `https://example.invalid/login?issuer=${ISSUER}&ticket=${TICKET}`,
      `yuri://login/?issuer=${ISSUER}&ticket=${TICKET}`,
      `yuri://login/extra?issuer=${ISSUER}&ticket=${TICKET}`,
      `yuri://login?issuer=${ISSUER}&ticket=${TICKET}&directoryUrl=https://evil.example`,
      `yuri://login?issuer=${ISSUER}&issuer=${ISSUER}&ticket=${TICKET}`,
      `yuri://login?issuer=${'A'.repeat(64)}&ticket=${TICKET}`,
      'yuri://connect?v=2&p=fixture',
      'yuri://connect?v=1&p=old',
      `yuri://tandem?issuerId=${ISSUER}&directoryUrl=https://evil.example`,
      `yuri-tandem://join?issuerId=${ISSUER}`,
      'https://host.example:2606',
    ];
    for (const raw of rejected) {
      expect(nativeLoginLink(raw), raw).toBeNull();
      expect(parseNativeDeepLink(raw), raw).toBeNull();
    }
  });

  it('resolves unindexed sessions through the captured Host and drops late replies', async () => {
    const session = { id: 'ses_1', directory: '/repo', title: 'Test' };
    const open = { session: vi.fn(), assistant: vi.fn() };
    const request = vi.fn().mockResolvedValue(session);
    const link = { type: 'session', sessionId: session.id } as const;
    await resolveDeepLinkTarget(link, { current: () => true, request }, [], [], open);
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/session/ses_1');
    expect(open.session).toHaveBeenCalledExactlyOnceWith({ ...session, updated: 0 });

    open.session.mockClear();
    let current = true;
    const flight = resolveDeepLinkTarget(link, { current: () => current, request }, [], [], open);
    current = false;
    await expect(flight).rejects.toThrow('notification_stale');
    expect(open.session).not.toHaveBeenCalled();
  });
});
