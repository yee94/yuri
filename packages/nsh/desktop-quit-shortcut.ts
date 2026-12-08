import { host, platform, signal } from 'nsh';

/** Aligned with Electron `packages/electron/quit-shortcut.mjs`. */
export const DESKTOP_QUIT_SHORTCUT_INTERVAL_MS = 2000;

export interface DesktopQuitShortcutOptions {
  quit: () => void;
  showHint: (owner: string | null) => void;
  hideHint: (owner: string | null) => void;
  now?: () => number;
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearSchedule?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface DesktopQuitShortcutController {
  request: (owner: string | null) => void;
  cancel: (owner?: string | null) => void;
}

/**
 * Pure macOS double-press Cmd+Q state machine matching Electron's `createQuitShortcut`.
 * First press arms a 2-second window and displays the centered hint on `owner`;
 * a second press on the same `owner` within the window invokes `quit()`.
 */
export function createDesktopQuitShortcut(
  options: DesktopQuitShortcutOptions,
): DesktopQuitShortcutController {
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((cb, ms) => setTimeout(cb, ms));
  const clearSchedule = options.clearSchedule ?? (timer => clearTimeout(timer));

  let pending: { owner: string | null; deadline: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let quitting = false;

  const cancel = (owner?: string | null) => {
    if (owner !== undefined && pending?.owner !== owner) return;
    if (timer !== null) {
      clearSchedule(timer);
      timer = null;
    }
    const previous = pending;
    pending = null;
    if (previous) options.hideHint(previous.owner);
  };

  const request = (owner: string | null) => {
    if (quitting) return;
    const timestamp = now();
    if (pending && pending.owner === owner && timestamp < pending.deadline) {
      cancel();
      quitting = true;
      options.quit();
      return;
    }
    cancel();
    pending = { owner, deadline: timestamp + DESKTOP_QUIT_SHORTCUT_INTERVAL_MS };
    timer = schedule(() => cancel(), DESKTOP_QUIT_SHORTCUT_INTERVAL_MS);
    options.showHint(owner);
  };

  return { request, cancel };
}

/** Window ID currently showing the centered "Press ⌘Q again to quit Yuri" hint, or null. */
export const desktopQuitHintOwner = signal<string | null>(null);

let activeController: DesktopQuitShortcutController | null = null;

export function cancelDesktopQuitShortcut(owner?: string | null): void {
  activeController?.cancel(owner);
}

/**
 * Subscribes to native macOS `desktop.quitShortcut` host events emitted by
 * `packages/nsh/desktop/src/modifiers.rs` and coordinates double-press Cmd+Q confirmation.
 */
export function installDesktopQuitShortcutMonitor(options: {
  onQuit: () => void;
  resolveOwner: () => string | null;
}): () => void {
  if (platform.os !== 'macos' || typeof host?.on !== 'function') {
    return () => {};
  }

  const controller = createDesktopQuitShortcut({
    quit: () => {
      desktopQuitHintOwner.set(null);
      options.onQuit();
    },
    showHint: owner => {
      desktopQuitHintOwner.set(owner);
    },
    hideHint: owner => {
      if (desktopQuitHintOwner() === owner) {
        desktopQuitHintOwner.set(null);
      }
    },
  });
  activeController = controller;

  let unsub: (() => void) | null = null;
  try {
    unsub = host.on('desktop.quitShortcut', (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      const phase = (payload as { phase?: unknown }).phase;
      if (phase === 'cancel') {
        controller.cancel();
        return;
      }
      if (phase === 'press') {
        const owner = options.resolveOwner();
        if (owner === null) {
          controller.cancel();
          options.onQuit();
          return;
        }
        controller.request(owner);
      }
    });
  } catch {
    // Ignore when running under a non-desktop host without native event listeners.
  }

  return () => {
    controller.cancel();
    if (activeController === controller) {
      activeController = null;
    }
    desktopQuitHintOwner.set(null);
    unsub?.();
  };
}

export function resetDesktopQuitShortcutForTest(): void {
  activeController?.cancel();
  activeController = null;
  desktopQuitHintOwner.set(null);
}
