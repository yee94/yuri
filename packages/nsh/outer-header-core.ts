import { mobileTabHeader } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { nativeControlScale } from './native-density';

export const outerHeaderActionSize = mobileTabHeader.actionSize * nativeControlScale;

export function outerHeaderHeight(topInset = 0) {
  return topInset + mobileTabHeader.topPadding + outerHeaderActionSize + mobileTabHeader.expandedShift;
}

export function outerHeaderContentTop(topInset = 0) {
  return outerHeaderHeight(topInset) + mobileTabHeader.contentGap;
}
/** Web `--yuri-mobile-header-fade`: the page background at 85%, never opaque; hangs 1.75rem below the header. */
export const HEADER_FADE_LENGTH = 28;
const FADE_ALPHA = 'd9';

/** Web `linear-gradient(fade 0%, fade calc(safe-area-top + 35%), transparent 100%)` as an alpha mask over the page background. */
export function headerFadeMask(total: number, safeTop = 0) {
  const hold = total > 0 ? Math.min(100, Math.max(0, (safeTop + total * 0.35) / total * 100)) : 0;
  return `linear-gradient(to bottom, #000000${FADE_ALPHA} 0%, #000000${FADE_ALPHA} ${hold.toFixed(2)}%, #00000000 100%)`;
}

/** Same fade as explicit RGBA stops for backends without `maskImage` (Android draws gradients as `backgroundImage`). */
export function headerFadeGradient(color: string, total: number, safeTop = 0, solidSafeTop = false) {
  const rgb = color.slice(0, 7), hold = total > 0 ? Math.min(100, Math.max(0, (safeTop + total * 0.35) / total * 100)) : 0;
  if (solidSafeTop && safeTop > 0 && total > 0) {
    const safe = Math.min(100, safeTop / total * 100);
    return `linear-gradient(to bottom, ${rgb} 0%, ${rgb} ${safe.toFixed(2)}%, ${rgb}${FADE_ALPHA} ${hold.toFixed(2)}%, ${rgb}00 100%)`;
  }
  return `linear-gradient(to bottom, ${rgb}${FADE_ALPHA} 0%, ${rgb}${FADE_ALPHA} ${hold.toFixed(2)}%, ${rgb}00 100%)`;
}
