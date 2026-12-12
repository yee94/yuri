import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { createNativeSpeech } from './speech';
import { NativeMessageActions } from './transcript-actions';
import { language } from './i18n';
import type { Message } from './model';
import type { SpeechSettings } from './speech-core';

function SpeechOwner(props: { remote: boolean; settings: () => SpeechSettings | undefined }) {
  const operation = { scope: { hostID: 'relay-window', lease: 'current' }, generation: 1, current: () => true, request: async () => ({}) };
  const speech = createNativeSpeech({ current: () => !props.remote, operation: () => operation, settings: props.settings });
  const message = (): Message => ({ id: 'neutral-message', role: 'assistant', text: 'Neutral response.', error: '', parts: [] } as unknown as Message);
  const history = { props: () => ({ target: { kind: 'assistant', id: 'neutral' }, scope: { current: () => true, busy: () => false }, onError: () => {} }) } as unknown as Parameters<typeof NativeMessageActions>[0]['history'];
  return <View><NativeMessageActions history={history} message={message} speech={speech} /><Text>{`status:${speech.state().status}`}</Text></View>;
}

/** Each open mounts a new speech owner, as entering a Chat does. */
export default function SpeechReopenTestApp() {
  language.set('en');
  const open = signal<'local' | 'remote' | null>('local');
  const settings = signal<SpeechSettings | undefined>({ visible: true, provider: 'openai-compatible', mode: 'sanitized' });
  return <View>
    <If when={open() === 'local'}><SpeechOwner remote={false} settings={settings} /></If>
    <If when={open() === 'remote'}><SpeechOwner remote settings={settings} /></If>
    <Button testID="speech-close" onPress={() => open.set(null)}><Text>Close</Text></Button>
    <Button testID="speech-open" onPress={() => open.set('local')}><Text>Open</Text></Button>
    <Button testID="speech-open-remote" onPress={() => open.set('remote')}><Text>Open remote</Text></Button>
    <Button testID="speech-settings-changed" onPress={() => settings.set(undefined)}><Text>Settings changed</Text></Button>
  </View>;
}
mount(SpeechReopenTestApp);
