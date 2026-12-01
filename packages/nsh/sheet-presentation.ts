import type { StyleProp, ViewStyle } from 'nsh';
import type { DialogProps } from 'nsh/base';

type DialogDetent = NonNullable<DialogProps['detents']>[number];

export function systemSheetOpeningDetents(fractions: readonly number[] | undefined, initial: number | undefined, iosMajor: number, viewportHeight?: number) {
  const valid = [...new Set(fractions?.filter(fraction => Number.isFinite(fraction) && fraction > 0 && fraction <= 1))].sort((a, b) => a - b);
  const ordered = valid.length ? valid : [.5, 1];
  const index = Math.min(Math.max(0, Math.trunc(initial ?? 0) || 0), ordered.length - 1);
  if (iosMajor === 15) {
    const detents: DialogDetent[] = ordered.length === 1 ? [ordered[0] <= .5 ? 'medium' : 'large'] : ['medium', 'large'];
    return { detents, defaultDetent: detents[index === 0 ? 0 : 1] };
  }
  const detents: DialogDetent[] = ordered.map(fraction => ordered.length === 1 && fraction === 1 ? 'large'
    : viewportHeight && viewportHeight > 0 ? { height: viewportHeight * fraction } : { fraction });
  return { detents, defaultDetent: detents[index] };
}

const isStyleList = (style: StyleProp<ViewStyle>): style is readonly StyleProp<ViewStyle>[] => Array.isArray(style);

/** UIKit owns sheet geometry and keyboard avoidance; content retains its own decoration. */
export function systemSheetContentStyle(style: StyleProp<ViewStyle>): StyleProp<ViewStyle> {
  if (!style) return style;
  if (isStyleList(style)) return style.map(systemSheetContentStyle);
  const { height, minHeight, maxHeight, marginBottom, borderRadius, borderTopLeftRadius, borderTopRightRadius, ...content } = style;
  return content;
}

export type SheetPresentation = Readonly<{ generation: number; phase: 'opening' | 'open' | 'closing' }>;

/** The presented UIKit controller owns completion; intent never recycles a closing root. */
export function createSheetPresentation(publish: (value: SheetPresentation | null) => void) {
  let value: SheetPresentation | null = null, requested = false, generation = 0, disposed = false;
  function update(next: SheetPresentation | null) { value = next; publish(next); }
  function start() { if (requested && !disposed && !value) update({ generation: ++generation, phase: 'opening' }); }
  return {
    request(open: boolean) {
      if (disposed) return;
      requested = open;
      if (!value) start();
      else if (!open && value.phase !== 'closing') update({ ...value, phase: 'closing' });
    },
    opened(id: number) {
      if (value?.generation !== id || value.phase !== 'opening') return false;
      update({ ...value, phase: 'open' }); return true;
    },
    dismissed(id: number, interactive = false) {
      if (value?.generation !== id) return false;
      if (interactive) requested = false;
      update(null); start(); return true;
    },
    dispose() { disposed = true; requested = false; },
  };
}
