import { computed, context, signal, windowSize, type JSX, type Size } from 'nsh';

/** A window enters the two-pane layout at this size and leaves it below the exit size. */
export const WIDE_LAYOUT_ENTER = Object.freeze({ width: 600, height: 600 });
export const WIDE_LAYOUT_EXIT = Object.freeze({ width: 580, height: 580 });
/** Portrait windows require full-size tablet width (11" iPad Air/Pro and above) so unfolded wide foldables and iPad mini return to the normal single-pane layout in portrait. */
export const WIDE_LAYOUT_PORTRAIT_ENTER_WIDTH = 820;
export const WIDE_LAYOUT_PORTRAIT_EXIT_WIDTH = 800;
const SIDEBAR = Object.freeze({ fraction: 0.28, min: 252, max: 296 });
const SIDE_PANE = Object.freeze({ fraction: 0.37, min: 288, max: 420, maxFraction: 0.44 });
const SIDEBAR_RESIZE = Object.freeze({ min: 220, max: 420, maxFraction: 0.46, minDetail: 340 });
const SIDE_PANE_RESIZE = Object.freeze({ min: 260, max: 560, maxFraction: 0.56, minDetail: 320 });
export type WideSheetSize = 'default' | 'expanded';
export const WIDE_SHEET_MAX_WIDTH = 600;
const WIDE_SHEET_MIN_GUTTER = 32;
export const WIDE_EXPANDED_SHEET_MAX_WIDTH = 1200;
const WIDE_EXPANDED_SHEET_MIN_GUTTER = 28;

/**
 * Two-pane decision for unfolded foldables and tablets.
 * Phones (including landscape), unfolded wide foldables in portrait (e.g. Duo, Galaxy Z Fold),
 * and portrait iPad mini stay in the normal single-pane layout.
 */
export function resolveWideLayout(size: Readonly<{ width: number; height: number }>, previous: boolean): boolean {
  if (!(size.width > 0 && size.height > 0)) return previous;
  const bound = previous ? WIDE_LAYOUT_EXIT : WIDE_LAYOUT_ENTER;
  if (!(size.width >= bound.width && size.height >= bound.height)) return false;
  if (size.width < size.height) {
    const portraitMinWidth = previous ? WIDE_LAYOUT_PORTRAIT_EXIT_WIDTH : WIDE_LAYOUT_PORTRAIT_ENTER_WIDTH;
    return size.width >= portraitMinWidth;
  }
  return true;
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

/**
 * Splits the left safe-area inset of the wide sidebar. iPads have no side cutouts, so a left
 * inset there is the windowed-app controls in the top-leading corner: only the header brand row
 * moves beside them. On other devices it is a full-height cutout that the whole column avoids.
 */
export function wideSidebarLeadingInsets(left: number, idiom: string): { column: number; header: number } {
  return idiom === 'pad' ? { column: 0, header: left } : { column: left, header: 0 };
}

/** Drag-resize bounds for the wide left sidebar, keeping enough room for the main workspace. */
export function wideSidebarBounds(windowWidth: number): { min: number; max: number } {
  const max = Math.max(
    SIDEBAR_RESIZE.min,
    Math.min(SIDEBAR_RESIZE.max, Math.round(windowWidth * SIDEBAR_RESIZE.maxFraction), windowWidth - SIDEBAR_RESIZE.minDetail),
  );
  return { min: SIDEBAR_RESIZE.min, max };
}

/** Drag-resize bounds for the wide right side pane, keeping enough room for the main workspace. */
export function wideSidePaneBounds(windowWidth: number): { min: number; max: number } {
  const max = Math.max(
    SIDE_PANE_RESIZE.min,
    Math.min(SIDE_PANE_RESIZE.max, Math.round(windowWidth * SIDE_PANE_RESIZE.maxFraction), windowWidth - SIDE_PANE_RESIZE.minDetail),
  );
  return { min: SIDE_PANE_RESIZE.min, max };
}

/** Resolves the effective left sidebar width given an optional user drag override. */
export function resolveWideSidebarWidth(windowWidth: number, override: number | null): number {
  if (override === null || !Number.isFinite(override)) return wideSidebarWidth(windowWidth);
  const bounds = wideSidebarBounds(windowWidth);
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(override)));
}

/** Resolves the effective right side pane width given an optional user drag override. */
export function resolveWideSidePaneWidth(windowWidth: number, override: number | null): number {
  if (override === null || !Number.isFinite(override)) return wideSidePaneWidth(windowWidth);
  const bounds = wideSidePaneBounds(windowWidth);
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(override)));
}

const sidebarOverrideSignal = typeof signal === 'function' ? signal<number | null>(null) : null;
const sidePaneOverrideSignal = typeof signal === 'function' ? signal<number | null>(null) : null;

export const wideSidebarOverride = (): number | null => sidebarOverrideSignal ? sidebarOverrideSignal() : null;
export const setWideSidebarOverride = (width: number | null): void => { sidebarOverrideSignal?.set(width); };
export const wideSidePaneOverride = (): number | null => sidePaneOverrideSignal ? sidePaneOverrideSignal() : null;
export const setWideSidePaneOverride = (width: number | null): void => { sidePaneOverrideSignal?.set(width); };

export const currentWideSidebarWidth = (windowWidth: number): number => resolveWideSidebarWidth(windowWidth, wideSidebarOverride());
export const currentWideSidePaneWidth = (windowWidth: number): number => resolveWideSidePaneWidth(windowWidth, wideSidePaneOverride());

/** Horizontally centered bottom-sheet frame used while the two-pane layout is active. */
export function wideSheetFrame(windowWidth: number, size: WideSheetSize = 'default'): { width: number; sideMargin: number } {
  const maxWidth = size === 'expanded' ? WIDE_EXPANDED_SHEET_MAX_WIDTH : WIDE_SHEET_MAX_WIDTH;
  const minGutter = size === 'expanded' ? WIDE_EXPANDED_SHEET_MIN_GUTTER : WIDE_SHEET_MIN_GUTTER;
  const width = Math.max(0, Math.min(maxWidth, windowWidth - minGutter * 2));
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
