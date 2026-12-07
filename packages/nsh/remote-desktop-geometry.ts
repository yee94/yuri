export type RemoteDesktopPoint = { x: number; y: number };
export type RemoteDesktopBounds = { x: number; y: number; width: number; height: number };
export type RemoteDesktopOrientation = 'portrait' | 'landscape';
export type RemoteDesktopBarEdge = 'top' | 'bottom' | 'leading' | 'trailing';
/** The control bar rests against one edge, `along` (0 = top/leading end, 1 = bottom/trailing end) of the way along it. */
export type RemoteDesktopBarPlace = { edge: RemoteDesktopBarEdge; along: number };
const barEdges: readonly RemoteDesktopBarEdge[] = ['top', 'bottom', 'leading', 'trailing'];

/** Android NSH applies NavPage supportedOrientations natively; iOS requires the host controller override. */
export const remoteDesktopUsesNativeOrientation = (os: string, params: Record<string, unknown>, hasOrientationHost: boolean) => hasOrientationHost && (os === 'android' || (os === 'ios' && params.nativeOrientation === true));
/** Toggle against the locked orientation when set, else the unshrunk window aspect so a tall IME cannot invert it. */
export const nextRemoteDesktopOrientation = (locked: RemoteDesktopOrientation | undefined, size: { width: number; height: number }, keyboardHeight = 0): RemoteDesktopOrientation => locked ? (locked === 'landscape' ? 'portrait' : 'landscape') : size.width > size.height + Math.max(0, keyboardHeight) ? 'portrait' : 'landscape';
/** Surface points are not transformed by NSH's measure(); invert only this page's rotation. */
export const remoteDesktopLocalPoint = (p: RemoteDesktopPoint, b: RemoteDesktopBounds, rot: number): RemoteDesktopPoint => rot === 90 ? { x: p.y - b.y, y: b.x + b.width - p.x } : rot === -90 ? { x: b.y + b.height - p.y, y: p.x - b.x } : { x: p.x - b.x, y: p.y - b.y };
export const remoteDesktopPageSize = (width: number, height: number, rotation: number) => rotation ? { width: height, height: width } : { width, height };
/** Bottom right upright, trailing bottom on its side. */
export const remoteDesktopBarStandard = (wide: boolean): RemoteDesktopBarPlace => wide ? { edge: 'trailing', along: 1 } : { edge: 'bottom', along: 1 };
export const remoteDesktopBarVertical = (place: RemoteDesktopBarPlace) => place.edge === 'leading' || place.edge === 'trailing';

/** The bar's centre: `area` is the page's safe rectangle, `margin` the gap kept from its edge. */
export function remoteDesktopBarCenter(place: RemoteDesktopBarPlace, size: { width: number; height: number }, area: RemoteDesktopBounds, margin: number): RemoteDesktopPoint {
  const spot = (start: number, length: number, room: number) => { const low = start + margin + length / 2, high = start + room - margin - length / 2; return high < low ? start + room / 2 : low + (high - low) * place.along; };
  if (place.edge === 'top') return { x: spot(area.x, size.width, area.width), y: area.y + margin + size.height / 2 };
  if (place.edge === 'bottom') return { x: spot(area.x, size.width, area.width), y: area.y + area.height - margin - size.height / 2 };
  if (place.edge === 'leading') return { x: area.x + margin + size.width / 2, y: spot(area.y, size.height, area.height) };
  return { x: area.x + area.width - margin - size.width / 2, y: spot(area.y, size.height, area.height) };
}
/** The place nearest where the bar was let go, so it never stops in the middle of the picture. */
export function remoteDesktopBarNearest(point: RemoteDesktopPoint, area: RemoteDesktopBounds): RemoteDesktopBarPlace {
  const x = Math.min(area.width, Math.max(0, point.x - area.x)), y = Math.min(area.height, Math.max(0, point.y - area.y));
  const edge = ([['top', y], ['bottom', area.height - y], ['leading', x], ['trailing', area.width - x]] as [RemoteDesktopBarEdge, number][]).reduce((a, b) => b[1] < a[1] ? b : a)[0];
  return { edge, along: Math.min(1, Math.max(0, edge === 'top' || edge === 'bottom' ? x / Math.max(1, area.width) : y / Math.max(1, area.height))) };
}
export const encodeRemoteDesktopBarPlace = (place: RemoteDesktopBarPlace) => `${place.edge}:${place.along}`;
export const decodeRemoteDesktopBarPlace = (value: string | null, wide: boolean): RemoteDesktopBarPlace => {
  const [edge, along] = (value ?? '').split(':'), frac = Number(along);
  return !barEdges.includes(edge as RemoteDesktopBarEdge) || !along || !Number.isFinite(frac) ? remoteDesktopBarStandard(wide) : { edge: edge as RemoteDesktopBarEdge, along: Math.min(1, Math.max(0, frac)) };
};
export const remoteDesktopSafeArea = (s: { top: number; right: number; bottom: number; left: number }, rot: number) =>
  rot === 90 ? { top: s.right, right: s.bottom, bottom: s.left, left: s.top } : rot === -90 ? { top: s.left, right: s.top, bottom: s.right, left: s.bottom } : s;
