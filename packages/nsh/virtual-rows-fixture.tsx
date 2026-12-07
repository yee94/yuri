/** Synthetic rows only: long collections inside one row of a real, self-scrolling NSH List. */
import { List, mount, signal, Text, View, type ListRef } from 'nsh';
import { Button } from 'nsh/base';
import { messageFrom } from './model';
import { nativeBodyRows } from './transcript-body-model';
import { createNativeRetainedState, NativeTranscriptBody } from './transcript-body';
import { NativeVirtualRows } from './virtual-rows';

const files = Array.from({ length: 2000 }, (_, index) => `file-${index}`);
const turn = nativeBodyRows([
  ...Array.from({ length: 60 }, (_, index) => messageFrom({ id: `step-${index}`, type: 'assistant', finish: 'tool-calls', content: [
    { id: `text-${index}`, type: 'text', text: `STEP ${index}` },
    { id: `call-${index}`, type: 'tool', name: 'webfetch', state: { status: 'completed', input: { url: `https://example.invalid/${index}` }, output: `OUTPUT ${index}` } },
  ] })!),
  messageFrom({ id: 'final', type: 'assistant', finish: 'stop', content: [{ id: 'last', type: 'text', text: 'FINAL TEXT' }] })!,
]);
const expanded = signal(false), activity = signal<boolean | undefined>(undefined);
const retained = createNativeRetainedState();
let list: ListRef | undefined;

function App() {
  return <View class="flex-1">
    <View class="flex-row">
      <Button testID="start" onPress={() => list?.scrollToIndex({ index: 0, animated: false })}><Text>Start</Text></Button>
      <Button testID="turn" onPress={() => list?.scrollToIndex({ index: 1, animated: false })}><Text>Turn</Text></Button>
      <Button testID="end" onPress={() => list?.scrollToEnd({ animated: false })}><Text>End</Text></Button>
      <Button testID="toggle" onPress={() => expanded.set(!expanded())}><Text>Toggle</Text></Button>
    </View>
    <List class="flex-1" testID="outer" each={['files', 'turn', ...Array.from({ length: 40 }, (_, index) => `filler-${index}`)]} keyExtractor={key => key} ref={node => { list = node ?? undefined; }} maintainVisibleContentPosition={{}}>
      {key => <View>
        <If when={key() === 'files'}><View>
          <NativeVirtualRows each={expanded() ? files : files.slice(0, 3)} rowKey={file => file} estimatedHeight={32}>{file => <View testID={file()} style={{ height: 32 }}><Text>{file()}</Text></View>}</NativeVirtualRows>
          <Text testID="files-end">Files end</Text>
        </View></If>
        <If when={key().startsWith('filler-')}><View style={{ height: 600 }}><Text>{key()}</Text></View></If>
        <If when={key() === 'turn'}><Each of={turn} key={row => row.key}>{row => <NativeTranscriptBody row={row()} retained={retained} activityChoice={activity()} onToggleActivity={(_, value) => activity.set(value)} target={{ kind: 'session', id: 'fixture', directory: '/workspace/project', title: 'Fixture' }} current={() => true} renderCard={() => <View />} />}</Each></If>
      </View>}
    </List>
  </View>;
}
mount(App);
