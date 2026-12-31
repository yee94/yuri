import { describe, expect, it, vi } from 'vitest';
import { buildDeepLink } from '../ui/src/apps/deepLinks';
import { deepLinkSettingsPage, markdownSessionLink, nativePairingLink, openScopedSessionLink, parseNativeDeepLink, resolveDeepLinkTarget } from './deep-links';

describe('chat Markdown session links', () => {
  it('only accepts existing-session navigation and preserves encoded directories', async () => {
    for (const url of ['yuri://connect?x=1', 'yuri://new?prompt=send', 'yuri://project/a', 'yuri://settings', 'unknown://session/a', 'https://example.org', 'file:///a']) {
      expect(markdownSessionLink(url)).toBeNull();
    }
    const directory = '/workspace/项目 B';
    const link = markdownSessionLink(buildDeepLink({ type: 'session', sessionId: 'ses_b', directory }));
    expect(link).toEqual({ type: 'session', sessionId: 'ses_b', directory });
    const open = vi.fn(), failure = vi.fn();
    const request = vi.fn().mockResolvedValue({ id: 'ses_b', directory, title: 'B' });
    await openScopedSessionLink(link!, { request, current: () => true }, open, failure);
    expect(request).toHaveBeenCalledExactlyOnceWith(`/api/session/ses_b?directory=${encodeURIComponent(directory)}`);
    expect(open).toHaveBeenCalledExactlyOnceWith({ id: 'ses_b', directory, title: 'B', updated: 0 });
    expect(failure).not.toHaveBeenCalled();
  });

  it('rejects missing or mismatched sessions and ignores stale results', async () => {
    const link = markdownSessionLink('yuri://session/ses_b?directory=%2FB')!;
    const open = vi.fn(), failure = vi.fn();
    let active = true;
    const request = vi.fn().mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce({ id: 'ses_a', directory: '/B' })
      .mockResolvedValueOnce({ id: 'ses_b', directory: '/A' }).mockResolvedValue({ id: 'ses_b', directory: '/B' });
    const follow = () => openScopedSessionLink(link, { request, current: () => active }, open, failure);
    await follow(); await follow(); await follow();
    const pending = follow();
    active = false;
    await pending;
    expect(failure).toHaveBeenCalledTimes(3);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('NSH external deep links', () => {
  it('accepts the Yuri vocabulary and receive-only aliases', () => {
    for (const scheme of ['yuri', 'openchamber', 'openchambery']) {
      expect(parseNativeDeepLink(`${scheme}://session/ses_1?dir=%2Frepo%20one`)).toEqual({ type: 'session', sessionId: 'ses_1', directory: '/repo one' });
      expect(parseNativeDeepLink(`${scheme}://new?path=%2Frepo&prompt=hello%20world`)).toMatchObject({ type: 'new-session', directory: '/repo', prompt: 'hello world' });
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

  it('normalizes legacy pairing links at the native redemption boundary', () => {
    const pairing = buildDeepLink({ type: 'connect', pairing: { v: 2, pairingId: 'fixture', secret: 'test-only', candidates: [{ type: 'lan', url: 'http://127.0.0.1:3000' }] } });
    expect(nativePairingLink(pairing.replace('yuri://', 'openchambery://'))).toBe(pairing);
    expect(nativePairingLink('yuri://connect?v=1&p=old')).toBeUndefined();
    expect(nativePairingLink('yuri://connect?v=2&p=invalid')).toBeUndefined();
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
