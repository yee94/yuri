export type RemoteDesktopPoint = { x: number; y: number };
export type RemoteDesktopBounds = { x: number; y: number; width: number; height: number };
export type RemoteDesktopOrientation = 'portrait' | 'landscape';

/** Android NSH applies NavPage supportedOrientations natively; iOS requires the host controller override. */
export function remoteDesktopUsesNativeOrientation(
  os: string,
  params: Record<string, unknown>,
  hasOrientationHost: boolean,
): boolean {
  return hasOrientationHost && (os === 'android' || (os === 'ios' && params.nativeOrientation === true));
}

/** Toggle against the locked orientation when set, else the unshrunk window aspect so a tall IME cannot invert it. */
export function nextRemoteDesktopOrientation(
  locked: RemoteDesktopOrientation | undefined,
  size: { width: number; height: number },
  keyboardHeight = 0,
): RemoteDesktopOrientation {
  if (locked) return locked === 'landscape' ? 'portrait' : 'landscape';
  return size.width > size.height + Math.max(0, keyboardHeight) ? 'portrait' : 'landscape';
}

/** Surface points are not transformed by NSH's measure(); invert only this page's rotation. */
export function remoteDesktopLocalPoint(point: RemoteDesktopPoint, bounds: RemoteDesktopBounds, rotation: number): RemoteDesktopPoint {
  if (rotation === 90) return { x: point.y - bounds.y, y: bounds.x + bounds.width - point.x };
  if (rotation === -90) return { x: bounds.y + bounds.height - point.y, y: point.x - bounds.x };
  return { x: point.x - bounds.x, y: point.y - bounds.y };
}

export function remoteDesktopPageSize(width: number, height: number, rotation: number) {
  return rotation ? { width: height, height: width } : { width, height };
}

export type RemoteDesktopBarEdge = 'top' | 'bottom' | 'leading' | 'trailing';
/** The control bar rests against one edge, `along` (0 = top/leading end, 1 = bottom/trailing end) of the way along it. */
export type RemoteDesktopBarPlace = { edge: RemoteDesktopBarEdge; along: number };
const barEdges: readonly RemoteDesktopBarEdge[] = ['top', 'bottom', 'leading', 'trailing'];

/** Bottom right upright, trailing bottom on its side. */
export function remoteDesktopBarStandard(wide: boolean): RemoteDesktopBarPlace {
  return wide ? { edge: 'trailing', along: 1 } : { edge: 'bottom', along: 1 };
}

export function remoteDesktopBarVertical(place: RemoteDesktopBarPlace) {
  return place.edge === 'leading' || place.edge === 'trailing';
}

/** The bar's centre: `area` is the page's safe rectangle, `margin` the gap kept from its edge. */
export function remoteDesktopBarCenter(place: RemoteDesktopBarPlace, size: { width: number; height: number }, area: RemoteDesktopBounds, margin: number): RemoteDesktopPoint {
  const spot = (start: number, length: number, room: number) => {
    const low = start + margin + length / 2, high = start + room - margin - length / 2;
    return high < low ? start + room / 2 : low + (high - low) * place.along;
  };
  if (place.edge === 'top') return { x: spot(area.x, size.width, area.width), y: area.y + margin + size.height / 2 };
  if (place.edge === 'bottom') return { x: spot(area.x, size.width, area.width), y: area.y + area.height - margin - size.height / 2 };
  if (place.edge === 'leading') return { x: area.x + margin + size.width / 2, y: spot(area.y, size.height, area.height) };
  return { x: area.x + area.width - margin - size.width / 2, y: spot(area.y, size.height, area.height) };
}

/** The place nearest where the bar was let go, so it never stops in the middle of the picture. */
export function remoteDesktopBarNearest(point: RemoteDesktopPoint, area: RemoteDesktopBounds): RemoteDesktopBarPlace {
  const x = Math.min(area.width, Math.max(0, point.x - area.x)), y = Math.min(area.height, Math.max(0, point.y - area.y));
  const gaps: [RemoteDesktopBarEdge, number][] = [['top', y], ['bottom', area.height - y], ['leading', x], ['trailing', area.width - x]];
  const edge = gaps.reduce((best, next) => next[1] < best[1] ? next : best)[0];
  const along = edge === 'top' || edge === 'bottom' ? x / Math.max(1, area.width) : y / Math.max(1, area.height);
  return { edge, along: Math.min(1, Math.max(0, along)) };
}

export function encodeRemoteDesktopBarPlace(place: RemoteDesktopBarPlace) {
  return `${place.edge}:${place.along}`;
}

export function decodeRemoteDesktopBarPlace(value: string | null, wide: boolean): RemoteDesktopBarPlace {
  const [edge, along] = (value ?? '').split(':');
  const fraction = Number(along);
  if (!barEdges.includes(edge as RemoteDesktopBarEdge) || along === undefined || along === '' || !Number.isFinite(fraction)) return remoteDesktopBarStandard(wide);
  return { edge: edge as RemoteDesktopBarEdge, along: Math.min(1, Math.max(0, fraction)) };
}

export function remoteDesktopSafeArea(safe: { top: number; right: number; bottom: number; left: number }, rotation: number) {
  if (rotation === 90) return { top: safe.right, right: safe.bottom, bottom: safe.left, left: safe.top };
  if (rotation === -90) return { top: safe.left, right: safe.top, bottom: safe.right, left: safe.bottom };
  return safe;
}
