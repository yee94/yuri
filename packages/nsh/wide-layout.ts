import { computed, context, windowSize, type JSX, type Size } from 'nsh';

/** A window enters the two-pane layout at this size and leaves it below the exit size. */
export const WIDE_LAYOUT_ENTER = Object.freeze({ width: 600, height: 600 });
export const WIDE_LAYOUT_EXIT = Object.freeze({ width: 580, height: 580 });
const SIDEBAR = Object.freeze({ fraction: 0.28, min: 252, max: 296 });
const SIDE_PANE = Object.freeze({ fraction: 0.37, min: 288, max: 420, maxFraction: 0.44 });
export const WIDE_SHEET_MAX_WIDTH = 600;
const WIDE_SHEET_MIN_GUTTER = 32;

/** Two-pane decision for unfolded foldables and tablets; phones (including landscape) stay single-pane. */
export function resolveWideLayout(size: Readonly<{ width: number; height: number }>, previous: boolean): boolean {
  if (!(size.width > 0 && size.height > 0)) return previous;
  const bound = previous ? WIDE_LAYOUT_EXIT : WIDE_LAYOUT_ENTER;
  return size.width >= bound.width && size.height >= bound.height;
}

/** Width of the left list column in the two-pane layout. */
export function wideSidebarWidth(windowWidth: number): number {
  return Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, Math.round(windowWidth * SIDEBAR.fraction)));
}

/** Width of the right side pane (sidechat, subagent, context) while the left sidebar is closed. */
export function wideSidePaneWidth(windowWidth: number): number {
  const desired = Math.min(SIDE_PANE.max, Math.max(SIDE_PANE.min, Math.round(windowWidth * SIDE_PANE.fraction)));
  return Math.min(desired, Math.max(0, Math.floor(windowWidth * SIDE_PANE.maxFraction)));
}

/** Horizontally centered bottom-sheet frame used while the two-pane layout is active. */
export function wideSheetFrame(windowWidth: number): { width: number; sideMargin: number } {
  const width = Math.max(0, Math.min(WIDE_SHEET_MAX_WIDTH, windowWidth - WIDE_SHEET_MIN_GUTTER * 2));
  return { width, sideMargin: Math.max(0, (windowWidth - width) / 2) };
}

let lastWide = false;
const wideComputed = typeof computed === 'function' && typeof windowSize === 'function'
  ? computed(() => (lastWide = resolveWideLayout(windowSize(), lastWide)))
  : null;

/** Reactive: true while the window uses the two-pane (list + detail) layout. */
export const wideLayout = (): boolean => wideComputed ? wideComputed() : false;

const paneSizeContext = typeof context === 'function' ? context<(() => Size) | null>(null) : null;
const detailPaneContext = typeof context === 'function' ? context<boolean>(false) : null;
const sidePaneContext = typeof context === 'function' ? context<boolean>(false) : null;
export type PaneNeighbors = Readonly<{ hasLeftNeighbor: boolean; hasRightNeighbor: boolean }>;
const paneNeighborsContext = typeof context === 'function' ? context<(() => PaneNeighbors) | null>(null) : null;

/**
 * Reactive size of the pane that hosts the current subtree. Defaults to the window; the
 * two-pane detail column and centered sheets provide their own measured size.
 */
export const paneSize = (): Size => {
  const own = paneSizeContext ? paneSizeContext() : null;
  if (own) return own();
  return typeof windowSize === 'function' ? windowSize() : { width: 0, height: 0 };
};

/** True inside the two-pane detail column, where pages render without a system navigation bar. */
export const inDetailPane = (): boolean => detailPaneContext ? detailPaneContext() : false;

/** True inside the right side pane (sidechat, subagent, context) when it replaces the left session list. */
export const inSidePane = (): boolean => sidePaneContext ? sidePaneContext() : false;

/** Reactive neighbor flags for the current embedded pane (which edges touch an adjacent column). */
export const paneNeighbors = (): PaneNeighbors | undefined => {
  const read = paneNeighborsContext ? paneNeighborsContext() : null;
  return read ? read() : undefined;
};

export const PaneSizeProvider = (props: { value: () => Size; children?: JSX.Element }): JSX.Element =>
  paneSizeContext ? paneSizeContext.Provider(props) : (props.children ?? null) as JSX.Element;

export const DetailPaneProvider = (props: { value: boolean; children?: JSX.Element }): JSX.Element =>
  detailPaneContext ? detailPaneContext.Provider(props) : (props.children ?? null) as JSX.Element;

export const SidePaneProvider = (props: { value: boolean; children?: JSX.Element }): JSX.Element =>
  sidePaneContext ? sidePaneContext.Provider(props) : (props.children ?? null) as JSX.Element;

export const PaneNeighborsProvider = (props: { value: () => PaneNeighbors; children?: JSX.Element }): JSX.Element =>
  paneNeighborsContext ? paneNeighborsContext.Provider(props) : (props.children ?? null) as JSX.Element;
