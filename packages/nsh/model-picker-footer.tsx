import { cleanup, keyboardFrame, safeArea, untracked, View, type JSX } from 'nsh';
import type { ModelPickerSheet } from './model-picker-presentation';

/** Actions fixed below a picker's content. On Android the Sheet's own footer holds them, so they follow the panel natively between detents. */
export function ModelPickerFooter(props: { sheet?: ModelPickerSheet; nativeClass?: string; children: () => JSX.Element }) {
  const sheet = props.sheet;
  if (!sheet?.native) return <>{props.children()}</>;
  // The keyboard lifts the panel only past the safe area, so the space the actions drop while it is up stays here.
  const entry = { render: () => <View class={props.nativeClass}>{props.children()}<View style={{ height: keyboardFrame().height > 0 ? safeArea().bottom : 0 }} /></View> };
  sheet.footer.set(entry);
  cleanup(() => { if (untracked(sheet.footer) === entry) sheet.footer.set(null); });
  return null;
}
