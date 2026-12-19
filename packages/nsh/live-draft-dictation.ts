/** Appends a transcript to a draft, inserting a space only when the draft does not already end with whitespace. */
export const draftWithTranscript = (draft: string, transcript: string) => transcript ? `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${transcript}` : draft;

/**
 * Wide-layout (tablet / unfolded foldable) tap dictation streams partial transcripts straight into the composer
 * draft like the desktop composer. Partials only replace text this owner wrote; any foreign edit stops streaming.
 * `end()` restores the snapshot so the caller applies the authoritative final transcript onto the original draft.
 */
export function createLiveDraftDictation(deps: { read: () => string; write: (text: string) => void }) {
  let base: string | undefined, expected = '';
  return {
    begin() { base = deps.read(); expected = base; },
    partial(text: string) {
      if (base === undefined || deps.read() !== expected) return;
      const next = draftWithTranscript(base, text.trim());
      if (next === expected) return;
      expected = next;
      deps.write(next);
    },
    end() {
      const snapshot = base;
      base = undefined;
      if (snapshot !== undefined && expected !== snapshot && deps.read() === expected) deps.write(snapshot);
    },
  };
}
