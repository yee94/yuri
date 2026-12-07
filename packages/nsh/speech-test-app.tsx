import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { createNativeSpeech } from './speech';
import { NativeToast, type ToastMessage } from './error-notice';
import { NativeMessageActions } from './transcript-actions';
import { language, t } from './i18n';
import type { Message } from './model';

export default function SpeechTestApp() {
  language.set('en');
  const active = signal(true);
  const notification = signal<ToastMessage | null>(null);
  const settings = { visible: true, provider: 'openai-compatible', mode: 'sanitized' };
  const speech = createNativeSpeech({ current: () => active(), settings: () => settings, onError: key => notification.set({ kind: 'error', title: t(key) }) });
  const message = (): Message => ({ id: 'neutral-message', role: 'assistant', text: '**Neutral response.**', error: '', parts: [] } as unknown as Message);
  const history = { props: () => ({ target: { kind: 'assistant', id: 'neutral' }, scope: { current: () => true, busy: () => false }, onError: () => {} }) } as unknown as Parameters<typeof NativeMessageActions>[0]['history'];
  return <View><NativeToast testID="speech-toast" active={active()} message={notification()} /><NativeMessageActions history={history} message={message} speech={speech} />
    <Text>{speech.state().status}</Text>
    <Button testID="speech-hide" onPress={() => active.set(false)}><Text>Hide page</Text></Button>
  </View>;
}
mount(SpeechTestApp);
