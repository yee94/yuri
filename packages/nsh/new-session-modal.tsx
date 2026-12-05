import { cleanup, effect, platform, signal, token, untracked, View, type JSX } from 'nsh';
import { NativeSheet } from './native-sheet';
import { androidFloatingSurface } from './glass-surface';
import { createNewSessionModalOwner, type NewSessionModalPresentation } from './new-session-modal-owner';
import { createModelPickerSheet, type ModelPickerSheet } from './model-picker-presentation';

/** The selection generation stays alive until the system sheet's real dismissal. */
export function NativeNewSessionModal<T extends string>(props: {
  value: T | null;
  active: () => boolean;
  onClose: () => void;
  onDismiss?: (value: T) => void;
  /** iOS only: this generation's close is committed and leaving; `onDismiss` still follows. */
  onDismissing?: (value: T) => void;
  dismissible?: boolean;
  height: number;
  children: (value: T, active: () => boolean, close: () => void, sheet: ModelPickerSheet) => JSX.Element;
}) {
  const presentation = signal<NewSessionModalPresentation<T> | null>(null);
  const owner = createNewSessionModalOwner<T>(next => presentation.set(next));
  effect(() => { const value = props.active() ? props.value : null; untracked(() => owner.request(value)); });
  cleanup(owner.dispose);
  return <Each of={presentation() ? [presentation()!.generation] : []}>{generation => {
    const id = generation(), value = presentation()!.value;
    const phase = () => presentation()?.generation === id ? presentation()!.phase : 'native-dismissing';
    const active = () => props.active() && props.value === value && presentation()?.generation === id && (phase() === 'sheet-opening' || phase() === 'open');
    const close = () => { if (owner.close(id)) props.onClose(); };
    const picker = value === 'model' || value === 'agent' || value === 'project' || value === 'branch';
    const sheet = createModelPickerSheet(close, picker && platform.os === 'android');
    const fixedActions = sheet.native && (value === 'project' || value === 'branch');
    const finish = () => {
      const result = owner.dialogClosed(id);
      if (result === 'interrupted') props.onClose();
      if (result !== 'stale') props.onDismiss?.(value);
    };
    return <NativeSheet detent={sheet.detent()} onDetentChange={sheet.onDetentChange} open={phase() === 'native-opening' || phase() === 'native-opening-cancelled' || phase() === 'sheet-opening' || phase() === 'open'}
      closeOnSwipe={props.dismissible !== false} closeOnBackdropPress={props.dismissible !== false} closeOnEscape={props.dismissible !== false}
      detents={picker ? [.72, .98] : [.5, 1]}
      onOpen={() => { owner.dialogOpened(id); owner.sheetOpened(id); }}
      onOpenChange={event => { if (!event.open) close(); }} onClose={finish}
      onDismissing={event => {
        if (event.interactive) close();
        if (presentation()?.generation === id) props.onDismissing?.(value);
      }}
      footer={fixedActions ? <Each of={sheet.footer() ? [sheet.footer()!] : []}>{entry => entry().render()}</Each> : undefined} footerClass="bg-background"
      popupClass="bg-background" popupStyle={sheet.native ? androidFloatingSurface(token('background')) : { height: picker ? sheet.height() : props.height }}>
      <Each of={[id]}>{() => <>{props.children(value, active, close, sheet)}</>}</Each>
    </NativeSheet>;
  }}</Each>;
}
