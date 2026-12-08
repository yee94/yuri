import { cleanup, effect, signal, untracked, type Signal } from 'nsh';

/** Aligned with Electron `useKeyboardShortcuts.ts` (`armAbortPrompt(3000)`). */
export const DESKTOP_ABORT_ESCAPE_WINDOW_MS = 3000;

export interface DesktopAbortEscapeControllerOptions {
  windowMs?: number;
  now?: () => number;
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearSchedule?: (timer: ReturnType<typeof setTimeout>) => void;
  onArm?: (expiresAt: number) => void;
  onClear?: () => void;
  onAbort: () => void;
}

export interface DesktopAbortEscapeController {
  press: () => 'armed' | 'aborted';
  clear: () => void;
  isArmed: () => boolean;
}

/**
 * Two-press Escape confirmation state machine for aborting an active chat run.
 * First press arms a 3-second confirmation window; a second press within that
 * window clears the prompt and invokes `onAbort`.
 */
export function createDesktopAbortEscapeController(
  options: DesktopAbortEscapeControllerOptions,
): DesktopAbortEscapeController {
  const windowMs = options.windowMs ?? DESKTOP_ABORT_ESCAPE_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((cb, ms) => setTimeout(cb, ms));
  const clearSchedule = options.clearSchedule ?? (timer => clearTimeout(timer));

  let expiresAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearSchedule(timer);
      timer = null;
    }
  };

  const clear = () => {
    clearTimer();
    if (expiresAt === null) return;
    expiresAt = null;
    options.onClear?.();
  };

  const isArmed = () => expiresAt !== null && now() < expiresAt;

  const press = (): 'armed' | 'aborted' => {
    const currentNow = now();
    if (expiresAt !== null && currentNow < expiresAt) {
      clear();
      options.onAbort();
      return 'aborted';
    }
    clearTimer();
    const nextExpiresAt = currentNow + windowMs;
    expiresAt = nextExpiresAt;
    options.onArm?.(nextExpiresAt);
    timer = schedule(() => {
      timer = null;
      if (expiresAt !== null && now() >= expiresAt) {
        expiresAt = null;
        options.onClear?.();
      }
    }, Math.max(windowMs, 0));
    return 'armed';
  };

  return { press, clear, isArmed };
}

// Per-window ref-counted signal tracking local Popovers/Sheets that consume Escape
// via Overlay `onCancel` / `closeOnEscape`. While any blocker is active, chat-level
// consuming Escape handlers step aside so popovers dismiss cleanly on first Escape.
const windowEscapeBlockerCounts = new Map<string, Signal<number>>();

function getBlockerSignal(windowId: string): Signal<number> {
  let sig = windowEscapeBlockerCounts.get(windowId);
  if (!sig) {
    sig = signal(0);
    windowEscapeBlockerCounts.set(windowId, sig);
  }
  return sig;
}

export function registerDesktopEscapeBlocker(windowId: string): () => void {
  const sig = getBlockerSignal(windowId);
  sig.set(untracked(sig) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, untracked(sig) - 1);
    sig.set(next);
  };
}

export function hasDesktopEscapeBlocker(windowId: string): boolean {
  return getBlockerSignal(windowId)() > 0;
}

/** Reactive helper that registers an Escape blocker on `windowId` while `active()` is true. */
export function bindDesktopEscapeBlocker(windowId: () => string, active: () => boolean): void {
  effect(() => {
    if (!active()) return;
    const release = registerDesktopEscapeBlocker(windowId());
    cleanup(release);
  });
}

export function resetDesktopEscapeBlockersForTest(): void {
  for (const sig of windowEscapeBlockerCounts.values()) {
    sig.set(0);
  }
  windowEscapeBlockerCounts.clear();
}
