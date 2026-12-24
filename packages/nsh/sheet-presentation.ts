import type { StyleProp, ViewStyle } from 'nsh';
import type { DialogProps } from 'nsh/base';
import { wideSheetFrame, type WideSheetSize } from './wide-layout';

type DialogDetent = NonNullable<DialogProps['detents']>[number];

export function systemSheetOpeningDetents(fractions: readonly number[] | undefined, initial: number | undefined, iosMajor: number, viewportHeight?: number) {
  const valid = [...new Set(fractions?.filter(f => Number.isFinite(f) && f > 0 && f <= 1))].sort((a, b) => a - b);
  const ordered = valid.length ? valid : [.5, 1], index = Math.min(Math.max(0, Math.trunc(initial ?? 0) || 0), ordered.length - 1);
  if (iosMajor === 15) {
    const detents: DialogDetent[] = ordered.length === 1 ? [ordered[0] <= .5 ? 'medium' : 'large'] : ['medium', 'large'];
    return { detents, defaultDetent: detents[index === 0 ? 0 : 1] };
  }
  const detents: DialogDetent[] = ordered.map(f => ordered.length === 1 && f === 1 ? 'large' : viewportHeight && viewportHeight > 0 ? { height: viewportHeight * f } : { fraction: f });
  return { detents, defaultDetent: detents[index] };
}

/** UIKit owns sheet geometry and keyboard avoidance; content retains its own decoration. */
export function systemSheetContentStyle(style: StyleProp<ViewStyle>): StyleProp<ViewStyle> {
  if (!style) return style;
  if (Array.isArray(style)) return (style as readonly StyleProp<ViewStyle>[]).map(systemSheetContentStyle);
  const { height, minHeight, maxHeight, marginBottom, borderRadius, borderTopLeftRadius, borderTopRightRadius, ...content } = style as ViewStyle;
  return content;
}

/** Side insets that center and limit a bottom panel which the sheet would otherwise attach to both edges. */
export function wideSheetPopupStyle(wide: boolean, windowWidth: number, size: WideSheetSize = 'default'): ViewStyle | undefined {
  if (!wide) return undefined;
  const { sideMargin } = wideSheetFrame(windowWidth, size);
  return { left: sideMargin, right: sideMargin };
}

/** Width for the iOS system sheet in the wide layout; 0 keeps UIKit's own width (phones, and native shells that predate the prop). */
export function systemSheetPreferredWidth(wide: boolean, windowWidth: number, size: WideSheetSize = 'default'): number {
  return wide ? wideSheetFrame(windowWidth, size).width : 0;
}

/**
 * Convert content height (excluding bottom safe area) into a `viewportDetents` fraction.
 * iOS 16+ `UISheetPresentationController.Detent.custom` returns height within the safe area
 * (UIKit adds `safeAreaInsets.bottom` when edge-attached), whereas Android sheets size against
 * the full viewport height including bottom safe area.
 */
export function contentSheetDetentFraction(
  contentHeight: number,
  windowHeight: number,
  bottomSafeArea: number,
  os: string | undefined,
  bounds: { min?: number; max: number },
): number {
  const extraBottom = os === 'ios' ? 0 : Math.max(0, bottomSafeArea);
  const raw = (Math.max(0, contentHeight) + extraBottom) / Math.max(1, windowHeight);
  const capped = Math.min(bounds.max, raw);
  return bounds.min !== undefined ? Math.max(bounds.min, capped) : capped;
}

export type SheetPresentation = Readonly<{ generation: number; phase: 'opening' | 'open' | 'closing' }>;

/** The presented UIKit controller owns completion; intent never recycles a closing root. */
export function createSheetPresentation(publish: (value: SheetPresentation | null) => void) {
  let value: SheetPresentation | null = null, requested = false, generation = 0, disposed = false;
  const update = (next: SheetPresentation | null) => { value = next; publish(next); };
  const start = () => { if (requested && !disposed && !value) update({ generation: ++generation, phase: 'opening' }); };
  return {
    request(open: boolean) { if (disposed) return; requested = open; if (!value) start(); else if (!open && value.phase !== 'closing') update({ ...value, phase: 'closing' }); },
    opened(id: number) { if (value?.generation !== id || value.phase !== 'opening') return false; update({ ...value, phase: 'open' }); return true; },
    dismissed(id: number, interactive = false) { if (value?.generation !== id) return false; if (interactive) requested = false; update(null); start(); return true; },
    dispose() { disposed = true; requested = false; },
  };
}
