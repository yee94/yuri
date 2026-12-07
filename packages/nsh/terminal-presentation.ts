import type { TerminalChunk } from './terminal-core';

/** One acknowledged browser batch in flight. Live deltas cross the bridge once, not
 * events × entire scrollback. Reset only on renderer reload or actual tab change. */
export function createTerminalPresentation() {
  let key: string | undefined, cursor = 0, serial = 0, previousLive: boolean | undefined, flight: { serial: number; cursor: number; key: string } | undefined;
  return {
    reset() { key = flight = previousLive = undefined; cursor = 0; },
    next(nextKey: string, chunks: readonly TerminalChunk[], live: boolean) {
      const changed = key !== nextKey, controlChanged = previousLive !== live;
      if (changed) { key = nextKey; cursor = 0; flight = undefined; }
      previousLive = live;
      const pending: TerminalChunk[] = [];
      if (!flight) {
        let start = 0, end = chunks.length;
        while (start < end) { const mid = (start + end) >>> 1; if (chunks[mid].id <= cursor) start = mid + 1; else end = mid; }
        for (let i = start, len = 0; i < chunks.length && len < 65_536; i++) { pending.push(chunks[i]); len += chunks[i].data.length; }
      }
      if (!changed && !controlChanged && !pending.length) return;
      const message = { type: 'render', key: nextKey, live, chunks: pending, serial: ++serial };
      if (pending.length) flight = { key: nextKey, cursor: pending.at(-1)!.id, serial };
      return message;
    },
    acknowledge(v: { key: unknown; cursor: unknown; serial: unknown }) {
      if (!flight || v.key !== flight.key || v.serial !== flight.serial || v.cursor !== flight.cursor) return false;
      cursor = flight.cursor; flight = undefined; return true;
    },
  };
}
