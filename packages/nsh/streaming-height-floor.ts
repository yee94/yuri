import { computed, signal, untracked } from 'nsh';

/**
 * Height a row must keep while its message is still streaming. Web never lets a streaming
 * row get shorter between frames (partial Markdown, tool/activity rows and the thinking
 * block re-flow, and the intermediate layout is taller or shorter than the next one);
 * native follows: the floor only rises while streaming and is released once the row settles.
 */
export function nextStreamingHeightFloor(previous: number, measured: number, streaming: boolean): number {
  if (!streaming) return 0;
  if (!Number.isFinite(measured) || measured <= 0) return previous;
  // Whole points: sub-point layout noise must not ratchet the floor upward on its own.
  return Math.max(previous, Math.floor(measured));
}

type Stream = { rowKey: string; messageID: string };

/** A grouped row can outlive several messages and restart streaming without a final layout event. */
export function createStreamingHeightFloor(streaming: () => boolean, rowKey: () => string, messageID: () => string) {
  const stream = computed<Stream | undefined>(previous => {
    if (!streaming()) return undefined;
    const key = rowKey(), id = messageID();
    return previous?.rowKey === key && previous.messageID === id ? previous : { rowKey: key, messageID: id };
  });
  const measured = signal<{ stream: Stream; height: number } | undefined>(undefined);
  const minHeight = () => {
    const current = stream();
    if (!current) return undefined;
    const last = measured();
    return last?.stream === current ? last.height : undefined;
  };
  function measure(height: number) {
    const current = untracked(stream);
    if (!current) return;
    const previous = untracked(minHeight) ?? 0;
    const next = nextStreamingHeightFloor(previous, height, true);
    if (next !== previous) measured.set({ stream: current, height: next });
  }
  return { minHeight, measure };
}
