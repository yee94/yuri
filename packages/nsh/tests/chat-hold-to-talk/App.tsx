import { mount, Scroll, setColorScheme, signal, Text, View } from 'nsh';
import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
import { createChatHoldToTalk } from '../../chat-hold-to-talk';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch, NativeInlineVoiceComposer } from '../../chat-hold-to-talk-view';

function App() {
  const result = signal(''), focus = signal(0), cancelled = signal(0), feedback = signal('');
  const tapRecording = signal(false), scrolled = signal(false);
  const owner = createChatHoldToTalk({
    canStart: () => true, active: (active, held) => tapRecording.set(active && !held),
    haptic: style => feedback.set(style),
    focus: () => focus.set(focus() + 1),
    failed: () => result.set('failed'),
    complete: (intent, text) => result.set(`${intent}: ${text}`),
    async start(capture) {
      const cancel = async () => { cancelled.set(cancelled() + 1); };
      capture.onCancel(cancel);
      capture.partial(tapRecording() ? '这是开头的字。先总结今天的改动，再给出三个可以验证的结果。最后保留这句话。' : '先总结今天的改动'); capture.level(.5);
      return { provider: 'local', finish: async () => ({ text: '先总结今天的改动。' }), cancel };
    },
  });
  const overlayVisible = () => owner.phase() !== 'idle' && !tapRecording();
  return <NavPage title="Voice fixture" headerVisible={!overlayVisible()} headerTransparent popOnBack={!overlayVisible()} popOnSwipe={!overlayVisible()} class="flex-1 bg-background">
    <If when={!overlayVisible()}><View testID="fixture-chat-header" class="absolute top-0 left-4"><Text>Chat controls</Text></View></If>
    <View class="absolute left-4 right-4" style={{ top: 65 }}>
      <Text class="text-foreground">按住说话 · NSH</Text>
      <Text class="text-foreground">{`focus:${focus()} cancel:${cancelled()} impact:${feedback()}`}</Text>
      <Text class="text-foreground">{result()}</Text>
    </View>
    <Scroll testID="fixture-voice-history" class="absolute left-4 right-4" style={{ top: 160, bottom: 110 }}
      onScroll={event => scrolled.set(event.offset.y > 60)}>
      {Array.from({ length: 20 }, (_, index) => <Text class="text-foreground" style={{ height: 60 }}>{`Message ${index + 1}`}</Text>)}
    </Scroll>
    <View class="absolute left-3 right-3" style={{ bottom: 46 }}>
      <NativeInlineVoiceComposer voice={{ owner, visible: tapRecording }} controlsClass="min-h-11 rounded-2xl bg-card flex-row items-center">
        <View class="min-h-11 flex-1 justify-center">
          <Text class="text-foreground">输入消息，按住转文字</Text>
          <NativeHoldToTalkTouch owner={owner} testID="fixture-voice-hold" />
        </View>
        <Button testID="fixture-voice-mic" onPress={owner.startInline}><Text>Mic</Text></Button>
      </NativeInlineVoiceComposer>
    </View>
    <If when={tapRecording() && scrolled()}><Text class="absolute left-4" style={{ top: 135 }}>Recording after scroll</Text></If>
    <If when={overlayVisible()}><NativeHoldToTalkOverlay owner={owner} /></If>
  </NavPage>;
}

setColorScheme('light');
const nav = createNavStack<'root' | 'voice'>(['root', 'voice']);
mount(() => <NavStack state={nav} class="flex-1">{route => route === 'voice' ? <App /> : <NavPage title="Home" />}</NavStack>);
