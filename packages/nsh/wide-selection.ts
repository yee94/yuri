import { batch, signal } from 'nsh';
import { wideLayout } from './wide-layout';

type Flag = { (): boolean; set(next: boolean): void };
type Reactive = { signal: (initial: boolean) => Flag; batch: <T>(fn: () => T) => T };

/**
 * One boolean signal per row key. Moving the selection writes only the previous and next
 * rows' flags, so a list of N rows reruns two row computations instead of N.
 */
export function createSelectionFlags(reactive: Reactive) {
  const flags = new Map<string, Flag>();
  let current: string | null = null;
  const flag = (key: string) => { let f = flags.get(key); if (!f) flags.set(key, (f = reactive.signal(key === current))); return f; };
  return {
    select(next: string | null) {
      if (next === current) return;
      const previous = current;
      current = next;
      reactive.batch(() => { if (previous !== null) flags.get(previous)?.set(false); if (next !== null) flag(next).set(true); });
    },
    isSelected: (key: string) => flag(key)(),
  };
}

/** Conversation row highlighted while the two-pane layout shows it in the detail column. */
export const sessionSelection = createSelectionFlags({ signal: initial => signal(initial), batch });

/** Whether a list row shows the selected state; phones never read a per-row flag. */
export const rowSelected = (key: string): boolean => wideLayout() && sessionSelection.isSelected(key);
