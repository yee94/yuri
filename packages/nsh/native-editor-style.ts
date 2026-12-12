import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { deviceAppearance } from './device-appearance';

/** Skills editable Inputs use device points, independently of displayed code scale. */
export function nativeEditorTextStyle() {
  const fontFamily = nativeChatTextStyle('code').fontFamily;
  const local = nativeAppearance.desktop?.()?.preferences().editorFontSize;
  const size = typeof local === 'number' ? local : deviceAppearance()?.editorFontSize;
  return { fontFamily, ...(size === undefined ? {} : { fontSize: size, lineHeight: size * 1.5 }) };
}
