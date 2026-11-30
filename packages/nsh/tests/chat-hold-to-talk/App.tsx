import { mount, setColorScheme, signal, Text, View } from 'nsh';
import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
import { createChatHoldToTalk } from '../../chat-hold-to-talk';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch } from '../../chat-hold-to-talk-view';

function App() {
  const result = signal(''), focus = signal(0), cancelled = signal(0), feedback = signal('');
  const owner = createChatHoldToTalk({
    canStart: () => true, active: () => {},
    haptic: style => feedback.set(style),
    focus: () => focus.set(focus() + 1),
    failed: () => result.set('failed'),
    complete: (intent, text) => result.set(`${intent}: ${text}`),
    async start(capture) {
      const cancel = async () => { cancelled.set(cancelled() + 1); };
      capture.onCancel(cancel);
      capture.partial('先总结今天的改动'); capture.level(.5);
      return { provider: 'local', finish: async () => ({ text: '先总结今天的改动。' }), cancel };
    },
  });
  const recording = () => owner.phase() !== 'idle';
  return <NavPage title="Voice fixture" headerVisible={!recording()} headerTransparent popOnBack={!recording()} popOnSwipe={!recording()} class="flex-1 bg-background">
    <If when={!recording()}><View testID="fixture-chat-header" class="absolute top-0 left-4"><Text>Chat controls</Text></View></If>
    <View class="absolute left-4 right-4" style={{ top: 65 }}>
      <Text class="text-foreground">按住说话 · NSH</Text>
      <Text class="text-foreground">{`focus:${focus()} cancel:${cancelled()} impact:${feedback()}`}</Text>
      <Text class="text-foreground">{result()}</Text>
    </View>
    <View class="absolute left-3 right-3 rounded-2xl bg-card justify-center" style={{ bottom: 46, height: 52 }}>
      <Button><Text class="text-foreground">输入消息，按住转文字</Text></Button>
      <NativeHoldToTalkTouch owner={owner} testID="fixture-voice-hold" />
    </View>
    <If when={recording()}><NativeHoldToTalkOverlay owner={owner} /></If>
  </NavPage>;
}

setColorScheme('light');
const nav = createNavStack<'root' | 'voice'>(['root', 'voice']);
mount(() => <NavStack state={nav} class="flex-1">{route => route === 'voice' ? <App /> : <NavPage title="Home" />}</NavStack>);
