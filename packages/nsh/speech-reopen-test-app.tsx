import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { createNativeSpeech, invalidateNativeSpeechSettings } from './speech';
import { NativeMessageActions } from './transcript-actions';
import { language } from './i18n';
import { app } from './state';
import type { Message } from './model';

function SpeechOwner(props: { remote: boolean }) {
  const speech = createNativeSpeech({ current: () => !props.remote });
  const message = (): Message => ({ id: 'neutral-message', role: 'assistant', text: 'Neutral response.', error: '', parts: [] } as unknown as Message);
  const history = { props: () => ({ target: { kind: 'assistant', id: 'neutral' }, scope: { current: () => true, busy: () => false }, onError: () => {} }) } as unknown as Parameters<typeof NativeMessageActions>[0]['history'];
  return <View><NativeMessageActions history={history} message={message} speech={speech} /><Text>{`status:${speech.state().status}`}</Text></View>;
}

/** Each open mounts a new speech owner, as entering a Chat does. */
export default function SpeechReopenTestApp() {
  language.set('en');
  app.runtimeScope.set({ hostID: 'speech-reopen-fixture', lease: 'fixture-lease' });
  const open = signal<'local' | 'remote' | null>('local');
  return <View>
    <If when={open() === 'local'}><SpeechOwner remote={false} /></If>
    <If when={open() === 'remote'}><SpeechOwner remote /></If>
    <Button testID="speech-close" onPress={() => open.set(null)}><Text>Close</Text></Button>
    <Button testID="speech-open" onPress={() => open.set('local')}><Text>Open</Text></Button>
    <Button testID="speech-open-remote" onPress={() => open.set('remote')}><Text>Open remote</Text></Button>
    <Button testID="speech-settings-changed" onPress={invalidateNativeSpeechSettings}><Text>Settings changed</Text></Button>
  </View>;
}
mount(SpeechReopenTestApp);
