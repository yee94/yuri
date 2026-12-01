type Position = { index: number; offset: number };
type ReadingList = {
  measureScrollPosition(): Promise<Position | null>;
  scrollToIndex(options: { index: number; viewOffset: number; animated: boolean }): void;
};
type ReadingHoldSource = {
  list: () => ReadingList | null | undefined;
  keys: () => readonly string[];
  indexOf: (key: string) => number | undefined;
  /** True while the reader follows the newest row; the inverted List keeps that end itself. */
  atLatest: () => boolean;
  /** The native List needs a keyed command in the same layout as the splice. */
  pinEdge: () => boolean;
  /** Changes whenever the user touches or drags the transcript. */
  interaction: () => number;
  /** No finger down and no scrolling in progress. */
  idle: () => boolean;
  /** Resolves after the next laid-out frame. */
  frame?: () => Promise<void>;
  /** Later checks, for rows that finish measuring after the commit frame. */
  settle?: () => Promise<void>;
};

/** Points of drift tolerated before the reading position is re-asserted. */
const DRIFT = 1;

const nextFrame = () => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); });
const settleDelay = () => new Promise<void>(resolve => { setTimeout(resolve, 280); });

/**
 * Keeps the reader's row on screen across an older-page commit.
 * The native List anchors visible rows itself; this verifies the result at rest and
 * restores the captured row and offset only when they moved without user input.
 */
export function createNativeReadingHold(source: ReadingHoldSource) {
  const frame = source.frame ?? nextFrame, settle = source.settle ?? settleDelay;
  let generation = 0;
  async function capture() {
    const list = source.list();
    const pin = source.pinEdge();
    if (!list || !source.idle() || source.atLatest() && !pin) return undefined;
    const keys = source.keys(), interaction = source.interaction(), started = generation;
    const position = await list.measureScrollPosition().catch(() => null);
    const key = position ? keys[position.index] : undefined;
    if (!position || key === undefined || list !== source.list() || keys !== source.keys() || interaction !== source.interaction() || started !== generation || !source.idle()) return undefined;
    return { list, keys, key, offset: position.offset, interaction, pin };
  }
  /** Call before the commit; the returned function runs after the commit is applied. */
  async function prepare() {
    const anchor = await capture();
    if (!anchor) return () => {};
    const run = ++generation;
    const holding = () => run === generation && anchor.list === source.list() && anchor.interaction === source.interaction() && source.idle();
    const verify = async () => {
      if (!holding()) return false;
      const index = source.indexOf(anchor.key);
      if (index === undefined) return false;
      const now = await anchor.list.measureScrollPosition().catch(() => null);
      if (!now || !holding()) return false;
      if (now.index !== index || Math.abs(now.offset - anchor.offset) > DRIFT) {
        anchor.list.scrollToIndex({ index, viewOffset: -anchor.offset, animated: false });
      }
      return true;
    };
    return () => {
      if (!holding() || source.keys() === anchor.keys) return;
      if (anchor.pin) {
        // The List can follow this keyed position as estimated row sizes settle.
        const index = source.indexOf(anchor.key);
        if (index !== undefined) anchor.list.scrollToIndex({ index, viewOffset: -anchor.offset, animated: false });
        return;
      }
      void (async () => {
        await frame(); await frame();
        if (!await verify()) return;
        await settle();
        await verify();
      })();
    };
  }
  return { prepare, cancel() { generation++; } };
}
