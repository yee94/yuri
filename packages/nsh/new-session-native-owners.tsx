import { nativeComponent } from 'nsh';

type NewSessionInputField = 'selection' | 'presets' | 'directory' | 'project' | 'branch' | 'branch-name';

const InputAX = nativeComponent<{ field: NewSessionInputField; label: string }, {
  failure: { code: string };
}>('yuri.newSession.inputAX', { props: ['field', 'label'], events: ['failure'] });

/** A nonvisual registration sibling; the existing NSH Input remains the editor. */
export function NativeNewSessionInputAX(props: { field: NewSessionInputField; label: string }) {
  return <InputAX field={props.field} label={props.label} accessible={false} accessibilityElementsHidden
    style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}
    onFailure={event => console.error(`[new-session-input-ax] ${props.field}: ${event.code}`)} />;
}
