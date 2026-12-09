import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';

type Session = { id: string; directory: string; parentID?: string; archivedAt?: number; settledAt?: number };
type Action = { label: string; onPress: () => void };
type Toast = {
  title: string;
  kind: string;
  options?: { durationMs?: number; countdown?: boolean; action?: Action; secondaryAction?: Action };
};
type Lane = { current: () => boolean; request: (path: string, method?: string, body?: unknown) => Promise<unknown> };

type Mutations = {
  DESKTOP_SESSION_UNDO_MS: number;
  archiveDesktopSessions(lane: Lane, sessions: Session[], options?: { settle?: boolean }): Promise<void>;
  deleteDesktopSessionsWithUndo(lane: Lane, sessions: Session[]): void;
  provideDesktopSidebarSessionOrder(read: () => Session[]): void;
  desktopPendingDeletedSessionIds(): ReadonlySet<string>;
};

const session = (id: string): Session => ({ id, directory: '/repo' });

function fixture() {
  const rt = createTestNshRuntime();
  const sessions = rt.signal<Session[]>([session('a'), session('b'), session('c')]);
  const toasts: Toast[] = [];
  const settings: unknown[] = [];
  const requests: string[] = [];
  const window = {};
  const lease = { current: true };
  const failing = new Set<string>();
  const chat: { id: string | null } = { id: null };
  const lane: Lane = {
    current: () => lease.current,
    request: async (url, method = 'GET', body) => {
      const archivedAt = (body as { archivedAt?: number } | undefined)?.archivedAt;
      const label = `${method} ${url.split('?')[0]}${archivedAt === 0 ? ' unarchive' : ''}`;
      requests.push(label);
      if (failing.has(label)) throw new Error('failed');
      return {};
    },
  };
  const imports: Record<string, unknown> = {
    nsh: rt,
    './desktop-host-pool': { useHostRuntime: () => null, runWithHostRuntime: (_: unknown, work: () => void) => work() },
    './desktop-state': {
      desktopOpenNewSession: () => { chat.id = null; },
      desktopOpenSession: (row: Session) => { chat.id = row.id; },
      desktopOpenSettings: (route: unknown) => settings.push(route),
      desktopShowToast: (title: string, kind: string, options?: Toast['options']) => toasts.push({ title, kind, options }),
      desktopState: { activeChat: () => (chat.id ? { kind: 'session', id: chat.id } : null) },
      useDesktopWindowState: () => window,
      runWithDesktopWindowState: (_: unknown, work: () => void) => work(),
    },
    './i18n': { t: (key: string) => key },
    './runtime': { query: () => 'directory=%2Frepo' },
    './state': {
      app: { sessions },
      refresh: async () => {},
      sessionIndexSupportsTaskSettle: () => true,
    },
  };
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-session-mutations.ts'), 'utf8');
  const exports = {} as Mutations;
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText,
    { exports, require: (id: string) => imports[id], setTimeout, clearTimeout, Date },
  );
  const visible = () => sessions().filter(row => !row.archivedAt).map(row => row.id).sort();
  return { ...exports, chat, sessions, toasts, settings, requests, lane, lease, failing, visible };
}

describe('desktop session archive and delete undo', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('archives optimistically, offers undo and the archive page, and restores on undo', async () => {
    const f = fixture();
    const pending = f.archiveDesktopSessions(f.lane, [f.sessions()[0]]);
    expect(f.visible()).toEqual(['b', 'c']);
    await pending;
    const toast = f.toasts[0];
    expect(toast.title).toBe('sessions.sidebar.session.archive.success');
    expect(toast.options).toMatchObject({ durationMs: f.DESKTOP_SESSION_UNDO_MS, countdown: true });
    toast.options?.secondaryAction?.onPress();
    expect(f.settings).toEqual([{ page: 'archived-sessions' }]);
    toast.options?.action?.onPress();
    expect(f.visible()).toEqual(['a', 'b', 'c']);
    await vi.runAllTimersAsync();
    expect(f.requests).toContain('PUT /api/yuri/sessions/a/archive unarchive');
  });

  it('advances the active session to the row below, then above, then a new session', async () => {
    const f = fixture();
    f.provideDesktopSidebarSessionOrder(() => f.sessions().filter(row => !row.archivedAt));
    f.chat.id = 'b';
    await f.archiveDesktopSessions(f.lane, [f.sessions()[1]]);
    expect(f.chat.id).toBe('c');
    await f.archiveDesktopSessions(f.lane, [f.sessions()[2]]);
    expect(f.chat.id).toBe('a');
    await f.archiveDesktopSessions(f.lane, [f.sessions()[0]]);
    expect(f.chat.id).toBeNull();
  });

  it('restores the row when the archive request fails and reports a failed undo', async () => {
    const f = fixture();
    f.failing.add('PUT /api/yuri/sessions/a/archive');
    await f.archiveDesktopSessions(f.lane, [f.sessions()[0]]);
    expect(f.visible()).toEqual(['a', 'b', 'c']);
    expect(f.toasts[0].title).toBe('sessions.sidebar.session.archive.error');

    f.failing.add('PUT /api/yuri/sessions/b/archive unarchive');
    await f.archiveDesktopSessions(f.lane, [f.sessions()[1]]);
    f.toasts[1].options?.action?.onPress();
    await vi.runAllTimersAsync();
    expect(f.visible()).toEqual(['a', 'c']);
    expect(f.toasts[2].title).toBe('sessions.sidebar.session.archive.undoFailed');
  });

  it('never writes an undo through a retired Host lease', async () => {
    const f = fixture();
    await f.archiveDesktopSessions(f.lane, [f.sessions()[0]]);
    const before = f.requests.length;
    f.lease.current = false;
    f.toasts[0].options?.action?.onPress();
    await vi.runAllTimersAsync();
    expect(f.requests).toHaveLength(before);
  });

  it('delays deletion and sends nothing when undone inside the window', async () => {
    const f = fixture();
    f.deleteDesktopSessionsWithUndo(f.lane, [f.sessions()[0]]);
    expect(f.visible()).toEqual(['b', 'c']);
    f.toasts[0].options?.action?.onPress();
    await vi.advanceTimersByTimeAsync(f.DESKTOP_SESSION_UNDO_MS * 2);
    expect(f.requests).toEqual([]);
    expect(f.visible()).toEqual(['a', 'b', 'c']);
    expect(f.desktopPendingDeletedSessionIds().size).toBe(0);
  });

  it('commits every delete made inside one window, including the first one', async () => {
    const f = fixture();
    f.deleteDesktopSessionsWithUndo(f.lane, [f.sessions()[0]]);
    await vi.advanceTimersByTimeAsync(1_000);
    f.deleteDesktopSessionsWithUndo(f.lane, [f.sessions()[0]]);
    await vi.advanceTimersByTimeAsync(f.DESKTOP_SESSION_UNDO_MS);
    expect(f.requests).toEqual(['DELETE /api/session/a', 'DELETE /api/session/b']);
    expect(f.visible()).toEqual(['c']);
  });

  it('restores a session whose delayed delete fails', async () => {
    const f = fixture();
    f.failing.add('DELETE /api/session/a');
    f.deleteDesktopSessionsWithUndo(f.lane, [f.sessions()[0]]);
    await vi.advanceTimersByTimeAsync(f.DESKTOP_SESSION_UNDO_MS);
    expect(f.visible()).toEqual(['a', 'b', 'c']);
    expect(f.toasts.at(-1)?.title).toBe('sessions.sidebar.session.delete.error');
  });

  it('does not delete through a Host lease that retired during the window', async () => {
    const f = fixture();
    f.deleteDesktopSessionsWithUndo(f.lane, [f.sessions()[0]]);
    f.lease.current = false;
    await vi.advanceTimersByTimeAsync(f.DESKTOP_SESSION_UNDO_MS);
    expect(f.requests).toEqual([]);
    expect(f.desktopPendingDeletedSessionIds().size).toBe(0);
  });
});
