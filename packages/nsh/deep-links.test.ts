import { describe, expect, it, vi } from 'vitest';
import { buildDeepLink } from '../ui/src/apps/deepLinks';
import {
  buildChatSessionLinkTarget,
  createChatSessionLinkOpener,
  deepLinkSettingsPage,
  nativePairingLink,
  parseNativeDeepLink,
  resolveChatSessionLink,
  resolveDeepLinkTarget,
} from './deep-links';
import type { ChatTarget, Session } from './model';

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

describe('NSH chat yuri://session markdown links', () => {
  const localTarget: ChatTarget = {
    kind: 'session',
    id: 'ses_current',
    title: 'Current',
    directory: '/Users/dev/project-a',
  };
  const remoteTarget: ChatTarget = {
    kind: 'session',
    id: 'ses_remote_current',
    title: 'Remote Current',
    directory: '/srv/team/app-a',
    remote: { hubId: 'hub-1', hostId: 'host-remote', instanceId: 'inst-1', scopeGeneration: 'gen-1' },
    remoteProject: {
      remote: { hubId: 'hub-1', hostId: 'host-remote', instanceId: 'inst-1', scopeGeneration: 'gen-1' },
      project: { id: 'proj-a', name: 'App A', path: '/srv/team/app-a' },
      directory: '/srv/team/app-a',
      hostLabel: 'Build Box',
    },
  };

  it('resolves same-project, cross-project, spaces/Chinese, and normalized POSIX/Windows directories within the current Host', async () => {
    const sessions: Session[] = [
      { id: 'ses_same', title: 'Same Project', directory: '/Users/dev/project-a', updated: 10 },
      { id: 'ses_cross_cn', title: 'Cross CN', directory: '/Users/dev/项目 B/子目录 one', updated: 20 },
      { id: 'ses_win', title: 'Windows Repo', directory: 'C:\\Users\\Alice\\My App', updated: 30 },
    ];
    const request = vi.fn(async (path: string) => {
      if (path === '/api/session/ses_unindexed?directory=%2FUsers%2Fdev%2Fother%20repo') {
        return { data: { id: 'ses_unindexed', title: 'Unindexed', location: { directory: '/Users/dev/other repo' } } };
      }
      if (path === '/api/session/ses_win_remote?directory=C%3A%2FUsers%2FAlice%2FRepo') {
        throw Object.assign(new Error('not found'), { status: 404 });
      }
      if (path === '/api/session/ses_win_remote') {
        return { data: { id: 'ses_win_remote', title: 'Win Remote', directory: 'c:\\Users\\Alice\\Repo\\' } };
      }
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    const scope = { current: () => true, request };

    // Cached same-project with trailing slash normalizes to match without extra request.
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_same', directory: '/Users/dev/project-a/' }, scope, sessions),
    ).resolves.toEqual({ status: 'resolved', session: sessions[0] });

    // Cached cross-project with Chinese and spaces.
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_cross_cn', directory: '/Users/dev/项目 B/子目录 one/' }, scope, sessions),
    ).resolves.toEqual({ status: 'resolved', session: sessions[1] });

    // Cached Windows path matches POSIX-style slashes and lowercase drive letter.
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_win', directory: 'c:/Users/Alice/My App/' }, scope, sessions),
    ).resolves.toEqual({ status: 'resolved', session: sessions[2] });
    expect(request).not.toHaveBeenCalled();

    // Unindexed session resolves via authoritative /api/session/:id lookup.
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_unindexed', directory: '/Users/dev/other repo/' }, scope, sessions),
    ).resolves.toEqual({
      status: 'resolved',
      session: { id: 'ses_unindexed', title: 'Unindexed', directory: '/Users/dev/other repo', updated: 0 },
    });

    // When directory-scoped lookup returns 404 due to Windows separator spelling, bare lookup verifies equivalence.
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_win_remote', directory: 'C:\\Users\\Alice\\Repo\\' }, scope, sessions),
    ).resolves.toEqual({
      status: 'resolved',
      session: { id: 'ses_win_remote', title: 'Win Remote', directory: 'c:\\Users\\Alice\\Repo\\', updated: 0 },
    });
  });

  it('reports not-found, directory-mismatch, ambiguous, invalid, and unavailable without opening or creating anything', async () => {
    const ambiguousSessions: Session[] = [
      { id: 'ses_dup', title: 'Dup A', directory: '/repo/a', updated: 1 },
      { id: 'ses_dup', title: 'Dup B', directory: '/repo/b', updated: 2 },
    ];
    const request = vi.fn(async (path: string) => {
      if (path === '/api/session/ses_moved?directory=%2Frepo%2Fold') {
        throw Object.assign(new Error('not found'), { status: 404 });
      }
      if (path === '/api/session/ses_moved') {
        return { data: { id: 'ses_moved', title: 'Moved', directory: '/repo/new' } };
      }
      if (path === '/api/session/ses_mismatch?directory=%2Frepo%2Fold') {
        return { data: { id: 'ses_mismatch', title: 'Mismatch', directory: '/repo/actual' } };
      }
      if (path === '/api/session/ses_down') {
        throw Object.assign(new Error('service unavailable'), { status: 503 });
      }
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    const scope = { current: () => true, request };

    await expect(resolveChatSessionLink({ sessionId: 'ses_dup' }, scope, ambiguousSessions)).resolves.toEqual({
      status: 'failed',
      reason: 'ambiguous',
    });
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_moved', directory: '/repo/old' }, scope, []),
    ).resolves.toEqual({ status: 'failed', reason: 'directory-mismatch' });
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_mismatch', directory: '/repo/old' }, scope, []),
    ).resolves.toEqual({ status: 'failed', reason: 'directory-mismatch' });
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_missing', directory: '/repo/a' }, scope, []),
    ).resolves.toEqual({ status: 'failed', reason: 'not-found' });
    await expect(resolveChatSessionLink({ sessionId: 'ses_down' }, scope, [])).resolves.toEqual({
      status: 'failed',
      reason: 'unavailable',
    });
    await expect(resolveChatSessionLink({ sessionId: 'active' }, scope, [])).resolves.toEqual({
      status: 'failed',
      reason: 'invalid',
    });
    await expect(resolveChatSessionLink({ sessionId: '../escape' }, scope, [])).resolves.toEqual({
      status: 'failed',
      reason: 'invalid',
    });
    await expect(
      resolveChatSessionLink({ sessionId: 'ses_ok', directory: '///' }, scope, []),
    ).resolves.toEqual({ status: 'failed', reason: 'invalid' });
  });

  it('keeps remote session links bound to their remote Host and drops stale remoteProject on cross-project hops', () => {
    const sameProjectSession: Session = { id: 'ses_r1', title: 'R1', directory: '/srv/team/app-a/', updated: 1 };
    const crossProjectSession: Session = { id: 'ses_r2', title: 'R2', directory: '/srv/team/app-b', updated: 1 };

    expect(buildChatSessionLinkTarget(remoteTarget, sameProjectSession)).toEqual({
      kind: 'session',
      id: 'ses_r1',
      title: 'R1',
      directory: '/srv/team/app-a/',
      remote: remoteTarget.remote,
      remoteProject: { ...remoteTarget.remoteProject, directory: '/srv/team/app-a/' },
    });

    const crossTarget = buildChatSessionLinkTarget(remoteTarget, crossProjectSession);
    expect(crossTarget).toEqual({
      kind: 'session',
      id: 'ses_r2',
      title: 'R2',
      directory: '/srv/team/app-b',
      remote: remoteTarget.remote,
    });
    expect(crossTarget.remoteProject).toBeUndefined();
  });

  it('handles opener failure notices, remote isolation, unavailable lane, and stale race cancellation', async () => {
    const opened: ChatTarget[] = [];
    const errors: Array<{ key: string; params?: Record<string, string> }> = [];
    const localSessions: Session[] = [{ id: 'ses_shared', title: 'Local Shadow', directory: '/local/shadow', updated: 1 }];

    // 1. Unavailable lane notifies connection error instead of failing silently.
    const offlineOpener = createChatSessionLinkOpener({
      currentTarget: () => localTarget,
      pageCurrent: () => true,
      lane: () => null,
      sessions: () => localSessions,
      openSession: target => opened.push(target),
      notifyError: (key, params) => errors.push({ key, params }),
    });
    expect(await offlineOpener({ sessionId: 'ses_shared' })).toBe(false);
    expect(opened).toEqual([]);
    expect(errors).toEqual([{ key: 'native.feedback.connection', params: undefined }]);

    // 2. Remote target ignores local app.sessions() and queries the remote lane only.
    errors.length = 0;
    const remoteRequest = vi.fn(async (path: string) => {
      expect(path).toBe('/api/session/ses_shared');
      return { data: { id: 'ses_shared', title: 'Remote Real', directory: '/srv/team/app-b' } };
    });
    const remoteOpener = createChatSessionLinkOpener({
      currentTarget: () => remoteTarget,
      pageCurrent: () => true,
      lane: () => ({ current: () => true, request: remoteRequest }),
      sessions: () => localSessions,
      openSession: target => opened.push(target),
      notifyError: (key, params) => errors.push({ key, params }),
    });
    expect(await remoteOpener({ sessionId: 'ses_shared' })).toBe(true);
    expect(remoteRequest).toHaveBeenCalledOnce();
    expect(opened).toEqual([
      {
        kind: 'session',
        id: 'ses_shared',
        title: 'Remote Real',
        directory: '/srv/team/app-b',
        remote: remoteTarget.remote,
      },
    ]);
    expect(errors).toEqual([]);

    // 3. Stale race: switching away mid-flight drops both openSession and error toast.
    opened.length = 0;
    let pageAlive = true;
    let resolveSlow!: (value: unknown) => void;
    const slowRequest = vi.fn(() => new Promise(resolve => { resolveSlow = resolve; }));
    const racingOpener = createChatSessionLinkOpener({
      currentTarget: () => localTarget,
      pageCurrent: () => pageAlive,
      lane: () => ({ current: () => true, request: slowRequest }),
      sessions: () => [],
      openSession: target => opened.push(target),
      notifyError: (key, params) => errors.push({ key, params }),
    });
    const inFlight = racingOpener({ sessionId: 'ses_slow' });
    pageAlive = false;
    resolveSlow({ data: { id: 'ses_slow', title: 'Late', directory: '/Users/dev/project-a' } });
    expect(await inFlight).toBe(false);
    expect(opened).toEqual([]);
    expect(errors).toEqual([]);
  });
});
