import { expect, it, vi } from 'vitest';
import { openDesktopSessionLink } from './desktop-session-link';
import { getDesktopWindowState } from './desktop-state';

const fixture = vi.hoisted(() => {
  const showToast = vi.fn();
  const windows = ['local', 'local', 'other'].map((host, i) => ({ windowId: String(i), boundConnectionId: () => host, showToast }));
  const session = { id: 'ses_b', directory: '/项目 B', title: 'B' };
  return { windows, showToast, open: vi.fn(), local: vi.fn().mockResolvedValue(session), other: vi.fn().mockResolvedValue(session) };
});

vi.mock('./desktop-state', () => ({
  desktopOpenSession: fixture.open,
  getDesktopWindowState: (id: string) => fixture.windows[Number(id)],
  listDesktopWindowIds: () => fixture.windows.map(win => win.windowId),
  runWithDesktopWindowState: (_win: unknown, fn: () => void) => fn(),
}));
vi.mock('./desktop-host-pool', () => ({
  desktopHostPool: {
    selectedConnectionId: () => 'local',
    get: (host: 'local' | 'other') => ({ captureHostOperation: () => ({ current: () => true, request: fixture[host] }) }),
  },
  runWithHostRuntime: (_runtime: unknown, fn: () => void) => fn(),
}));
vi.mock('./desktop-window-manager', () => ({ getDesktopWindowRef: () => undefined }));
vi.mock('./i18n', () => ({ t: (key: string) => key }));

it('queries each host once and keeps the original window when two hosts own the same session', async () => {
  const link = { type: 'session', sessionId: 'ses_b', directory: '/项目 B' } as const;
  await openDesktopSessionLink(link, getDesktopWindowState('0')!, () => true, 'markdown');
  expect(fixture.local).toHaveBeenCalledTimes(1);
  expect(fixture.other).toHaveBeenCalledTimes(1);
  expect(fixture.open).not.toHaveBeenCalled();
  expect(fixture.showToast).toHaveBeenCalledExactlyOnceWith('sessions.toast.linkUnavailable', 'error');
});
