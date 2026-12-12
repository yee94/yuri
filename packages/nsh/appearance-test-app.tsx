import { mount, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeAppearanceSync, nativeAppearance, nativeChatSurfaceStyle, nativeChatTextStyle, refreshNativeAppearance } from './appearance';
import { loadConnections } from './state';
import { NativeAppearanceFeedback } from './appearance-feedback';
import { language } from './i18n';
import { messageFrom } from './model';
import { NativeTranscriptBody } from './transcript-body';
import { nativeBodyRows } from './transcript-body-model';

// CLI-only fixture entrypoint; never imported by App.tsx or the iOS Host.
void loadConnections().catch(error => { console.error('Appearance fixture admission failed', error); });
language.set('en');
const [turn] = nativeBodyRows([messageFrom({ id: 'reply', type: 'assistant', finish: 'stop', text: 'Native assistant body `inline-para`\n\n- bullet `inline-ul`\n\n1. item `inline-ol`\n\n```ts\nfenced-code\n```' })!]);
const [reasoningTurn] = nativeBodyRows([messageFrom({ id: 'thinking', type: 'assistant', content: [{ id: 'trace', type: 'reasoning', text: 'Synthetic reasoning trace' }] })!]);
function AppearanceFixture() {
  return <View>
    <NativeAppearanceSync />
    <NativeAppearanceFeedback />
    <Button testID="refresh-appearance" onPress={() => { void refreshNativeAppearance(); }}><Text>Refresh appearance</Text></Button>
    <Text testID="appearance-ready">{() => nativeAppearance.current()?.mode ?? (nativeAppearance.error() ? 'failed' : 'loading')}</Text>
    <View style={nativeChatSurfaceStyle('user')}>
      <Text testID="appearance-user" style={nativeChatTextStyle('user')}>Native user body</Text>
    </View>
    <NativeTranscriptBody row={turn!} target={{ kind: 'session', id: 'fixture', directory: '/workspace/project', title: 'Fixture' }} current={() => true} renderCard={() => null} />
    <NativeTranscriptBody row={reasoningTurn!} live streaming target={{ kind: 'session', id: 'fixture', directory: '/workspace/project', title: 'Fixture' }} current={() => true} renderCard={() => null} />
    <Text testID="appearance-code" style={nativeChatTextStyle('code')}>Native code body</Text>
  </View>;
}
mount(AppearanceFixture);
