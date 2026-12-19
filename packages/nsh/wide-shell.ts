import { wideSidebarWidth, wideSidePaneWidth } from './wide-layout';

/** Hairline between adjacent columns in the wide layout. */
export const WIDE_DIVIDER_WIDTH = 0.5;

/** Soft theme-derived column divider matching Desktop's foreground alpha (never harsh opaque border grey). */
export function wideDividerColor(foreground: string, dark: boolean): string {
  return `color-mix(in srgb, ${foreground} ${dark ? 6 : 8}%, transparent)`;
}

type PaneBox = { width: number; height: number };
type ShellTarget = { kind: string; id: string; title?: string; directory: string; remote?: { hubId: string; hostId: string; instanceId: string } };
/** The slice of an app route the two-pane shell reads; keeps these decisions free of the navigation module. */
export type ShellRoute = { kind: string; target?: ShellTarget };

/**
 * Which columns are visible in the wide layout. At most two columns appear at once:
 * opening the right side pane closes the left session list, and closing it brings the list back.
 */
export function wideColumnsLayout(wide: boolean, options: { hasDetail: boolean; hasSide: boolean; sidebarHidden: boolean }) {
  if (!wide) return { showLeft: true, showDetail: false, showSide: false };
  if (!options.hasDetail) return { showLeft: true, showDetail: true, showSide: false };
  if (options.hasSide) return { showLeft: false, showDetail: true, showSide: true };
  return { showLeft: !options.sidebarHidden, showDetail: true, showSide: false };
}

/** Size of the list column: the window on phones, the sidebar-wide strip while wide. */
export function leftPaneSize(wide: boolean, window: PaneBox, sidebarWidth?: number): PaneBox {
  return wide ? { width: sidebarWidth ?? wideSidebarWidth(window.width), height: window.height } : window;
}

/** Detail column size before its first layout pass reports the measured one. */
export function detailPaneFallbackSize(window: PaneBox, columns: { showLeft?: boolean; showSide?: boolean; leftWidth?: number; sideWidth?: number } = {}): PaneBox {
  const showLeft = columns.showLeft ?? !columns.showSide;
  const showSide = columns.showSide ?? false;
  const reserved = (showLeft ? (columns.leftWidth ?? wideSidebarWidth(window.width)) + WIDE_DIVIDER_WIDTH : 0)
    + (showSide ? (columns.sideWidth ?? wideSidePaneWidth(window.width)) + WIDE_DIVIDER_WIDTH : 0);
  return { width: Math.max(0, window.width - reserved), height: window.height };
}

/** Right side pane size before its first layout pass reports the measured one. */
export function sidePaneFallbackSize(window: PaneBox, sideWidth?: number): PaneBox {
  return { width: sideWidth ?? wideSidePaneWidth(window.width), height: window.height };
}

/** Absolute frame of the tab bar: full width on phones, the list column's width while wide. */
export function tabBarFrame(width?: number) {
  return width === undefined ? { position: 'absolute' as const, left: 0, right: 0, bottom: 0 } : { position: 'absolute' as const, left: 0, bottom: 0, width };
}

/**
 * iOS keeps UIKit's tab bar across the screen. Inside the list column a regular-width UIKit bar would lay
 * each title beside its icon and truncate it, so the column uses the floating pill with stacked titles instead.
 */
export function usesSystemTabBar(os: string, width?: number): boolean {
  return os === 'ios' && width === undefined;
}

/** The local session id whose attention should read as viewed, or null for remote, assistant and non-chat pages. */
export function viewedLocalSessionID(route: ShellRoute | undefined): string | null {
  const target = route?.kind === 'chat' ? route.target : undefined;
  return target?.kind === 'session' && !target.remote ? target.id : null;
}

/** Local sessions that must survive retention sweeps because a mounted page shows them. */
export function protectedSessionIDs(routes: readonly (ShellRoute | undefined)[]): Set<string> {
  const ids = new Set<string>();
  for (const route of routes) { const id = route?.kind === 'chat' && route.target?.kind === 'session' ? route.target.id : undefined; if (id) ids.add(id); }
  return ids;
}

/** Stable identity of a conversation row across the lists that can open it. */
export function sessionSelectionKey(target: ShellTarget): string {
  if (target.kind === 'assistant') return `assistant:${target.id}`;
  return target.remote ? JSON.stringify([target.remote.hubId, target.remote.hostId, target.remote.instanceId, target.directory, target.id]) : `session:${target.id}`;
}

/** Selection key for the page shown in the detail column; drafts and other pages select nothing. */
export function selectedSessionKey(route: ShellRoute | undefined): string | null {
  return route?.kind === 'chat' && route.target ? sessionSelectionKey(route.target) : null;
}

/** Maps a wide-only detail route (shown in the main workspace beside the PC sidebar) back to its phone Home tab on fold. */
export function tabForWideOnlyDetailRoute(route: ShellRoute | undefined): number | null {
  if (route?.kind === 'assistant-home') return 1;
  if (route?.kind === 'scheduled-home') return 2;
  if (route?.kind === 'usage-insights') return 4;
  return null;
}
