import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { sessionEvents } from '@/lib/sessionEvents';
import { DesktopStarPrompt } from './DesktopStarPrompt';

const fixtures = vi.hoisted(() => ({
  bridge: { check: vi.fn(), star: vi.fn() },
  local: true,
  mountedToast: null as Root | null,
  message: vi.fn(),
}));
vi.mock('@/lib/desktop', () => ({ getDesktopGitHubStarBridge: () => fixtures.local ? fixtures.bridge : undefined }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/icon/Icon', () => ({ Icon: () => null }));
vi.mock('@/sync/sync-context', () => ({ useSessionIdsWithPendingRequests: () => new Set() }));
vi.mock('@/sync/session-ui-store', () => ({ useSessionUIStore: () => 'session' }));
vi.mock('@/stores/useUIStore', () => ({ useUIStore: () => false }));
vi.mock('@/components/ui/toast', () => ({
  toast: {
    custom: (render: () => ReactNode) => fixtures.mountedToast?.render(render()),
    dismiss: () => fixtures.mountedToast?.render(null),
    message: fixtures.message,
  },
}));

let appElement: HTMLDivElement;
let toastElement: HTMLDivElement;
let appRoot: Root;
const STORAGE_KEY = 'yuri.github-star';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.localStorage.clear();
  fixtures.local = true;
  fixtures.bridge.check.mockReset().mockResolvedValue('cli');
  fixtures.bridge.star.mockReset().mockResolvedValue('starred');
  fixtures.message.mockClear();
  appElement = document.createElement('div');
  toastElement = document.createElement('div');
  document.body.append(appElement, toastElement);
  appRoot = createRoot(appElement);
  fixtures.mountedToast = createRoot(toastElement);
});

afterEach(async () => {
  await act(async () => appRoot.unmount());
  await act(async () => fixtures.mountedToast?.unmount());
  fixtures.mountedToast = null;
  appElement.remove();
  toastElement.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const render = () => act(async () => appRoot.render(<DesktopStarPrompt />));
const waitForIdle = () => act(async () => vi.advanceTimersByTimeAsync(15_000));

test('waits for five unique completions and idle, then stars only after an explicit click', async () => {
  await render();
  await act(async () => {
    for (const id of ['1', '2', '3', '4', '4']) sessionEvents.notifyViewedTurnSuccess(id);
  });
  await waitForIdle();
  expect(fixtures.bridge.check).not.toHaveBeenCalled();

  await act(async () => sessionEvents.notifyViewedTurnSuccess('5'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    window.dispatchEvent(new Event('keydown'));
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(fixtures.bridge.check).not.toHaveBeenCalled();

  await waitForIdle();
  expect(fixtures.bridge.check).toHaveBeenCalledOnce();
  expect(fixtures.bridge.star).not.toHaveBeenCalled();
  expect(toastElement.textContent).toContain('desktop.star.starAction');
  await act(async () => toastElement.querySelectorAll('button')[1].click());
  expect(fixtures.bridge.star).toHaveBeenCalledExactlyOnceWith(true);
  expect(fixtures.message).toHaveBeenCalledWith('desktop.star.thanks', expect.anything());
  expect(window.localStorage.getItem(STORAGE_KEY)).toBe('dismissed');
  expect(toastElement.textContent).toBe('');
});

test('offers the browser fallback and persists dismissal without touching the GitHub account', async () => {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(['1', '2', '3', '4', '5']));
  fixtures.bridge.check.mockResolvedValue('browser');
  await render();
  await waitForIdle();
  expect(toastElement.textContent).toContain('desktop.star.browserAction');
  await act(async () => toastElement.querySelectorAll('button')[0].click());
  expect(fixtures.bridge.star).not.toHaveBeenCalled();
  expect(window.localStorage.getItem(STORAGE_KEY)).toBe('dismissed');
  await act(async () => appRoot.render(null));
  await render();
  await waitForIdle();
  expect(fixtures.bridge.check).toHaveBeenCalledOnce();
  expect(toastElement.textContent).toBe('');
});

test('suppresses the card behind a dialog and when the account already starred Yuri', async () => {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(['1', '2', '3', '4', '5']));
  const dialog = document.createElement('div');
  dialog.setAttribute('aria-modal', 'true');
  document.body.append(dialog);
  fixtures.bridge.check.mockResolvedValue('starred');
  await render();
  await waitForIdle();
  expect(fixtures.bridge.check).not.toHaveBeenCalled();

  dialog.remove();
  await act(async () => window.dispatchEvent(new Event('keydown')));
  await waitForIdle();
  expect(fixtures.bridge.check).toHaveBeenCalledOnce();
  expect(fixtures.bridge.star).not.toHaveBeenCalled();
  expect(window.localStorage.getItem(STORAGE_KEY)).toBe('dismissed');
  expect(toastElement.textContent).toBe('');
});
