import { cleanup, computed, effect, signal, untracked } from 'nsh';
import { readSessionTitleGeneration } from './text-motion-model';

/**
 * Shared reactive title-generation shimmer signal across NSH desktop, mobile,
 * and remote session surfaces. Mirrors Electron `SessionNodeItem`: requires
 * `metadata.yuri.titleRefresh.isGenerating === true` plus an unexpired
 * `generationExpiresAt` deadline, and automatically clears when the deadline elapses.
 */
export function createSessionTitleGeneratingSignal(
  metadata: () => Record<string, unknown> | undefined,
) {
  const expiredDeadline = signal(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  cleanup(clear);
  effect(() => {
    clear();
    const { active, expiresAt } = readSessionTitleGeneration(metadata());
    if (!active || expiresAt <= 0) return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      untracked(() => expiredDeadline.set(expiresAt));
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      expiredDeadline.set(expiresAt);
    }, remaining);
  });
  return computed(() => {
    const { active, expiresAt } = readSessionTitleGeneration(metadata());
    return active && expiresAt > Date.now() && expiredDeadline() !== expiresAt;
  });
}
