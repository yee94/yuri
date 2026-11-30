import { cleanup, computed, host, mount, setColorScheme, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { messageFrom } from './model';
import { nativeBodyRows } from './transcript-body-model';
import { NativeTranscriptBody } from './transcript-body';
import { createActivityMaterializer } from './transcript-materialization';
import { app } from './state';

const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAA3UlEQVR4nO3QMQ0CAQBFsfOCDWzghRkvOGDBBjYwgQeW9y9pUgU9Lo/X6Xzf19M58jXRu/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7zo+t9vpXJ/30xEtWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl87Q8/tHfGiUSW6AgAAAAASUVORK5CYII=';
const message = (slim: boolean) => messageFrom({ id: 'media-user', type: 'user', content: [
  { id: 'text', type: 'text', text: '使用 [skill:review] 看看 [/work/photo.png] 和 [/work/sample.png]。' },
  { id: 'file', type: 'file', filename: 'photo.png', mime: 'image/png', ...(slim ? { slim: true } : { url: pixel }) },
  { id: 'note', type: 'file', filename: 'notes.txt', mime: 'text/plain', url: 'file:///work/notes.txt' },
  { id: 'sample', type: 'file', filename: 'sample.png', mime: 'image/png', url: pixel },
] })!;
/** Production message/attachment/preview components with synthetic exact-fill and Host responses. */
function Fixture() {
  const source = signal(message(true)), active = signal(true), opened = signal(''), revision = signal(0), reads = signal(0);
  const contact = signal(false);
  const fileReads = signal(0);
  const originalCall = host.call, originalAvailable = host.available;
  host.available = () => true;
  host.call = async function <T>(name: string, data?: unknown, options?: { timeout?: number }): Promise<T> {
    if (name === 'resources.read') {
      const request = data as { path?: string; expectedHost?: { lease: string } };
      if (request.path !== '/work/my image.png' || request.expectedHost?.lease !== 'renewed-authority') throw new Error('Unexpected fixture read');
      fileReads.set(fileReads() + 1);
      return { kind: 'image', lease: 'fixture-image', thumbnail: pixel, width: 120, height: 80 } as T;
    }
    if (name === 'resources.cancel' || name === 'resources.release' || name === 'resources.close') return undefined as T;
    return originalCall<T>(name, data, options);
  };
  cleanup(() => { host.call = originalCall; host.available = originalAvailable; });
  const bot = { kind: 'assistant' as const, id: 'bot', title: 'Bot', directory: '/work' };
  const reply = messageFrom({ id: 'media-reply', type: 'assistant', content: [
    { type: 'text', text: '![Preview](/work/my%20image.png)' },
    { type: 'text', text: '```mermaid\nflowchart LR\nA[开始] --> B[结束]\n```' },
    { type: 'text', text: '```mermaid\ninvalid diagram\n```' },
  ] })!;
  const imagesOnly = messageFrom({ id: 'media-images', type: 'user', content: Array.from({ length: 4 }, (_, index) => ({
    id: `image-${index}`, type: 'file', filename: `image-${index}.png`, mime: 'image/png', url: pixel,
  })) })!;
  const contactRow = nativeBodyRows([reply], [], bot.id)[0]!;
  const materializer = createActivityMaterializer({ current: active, message: () => source(), changed: () => revision.set(revision() + 1),
    read: async () => { reads.set(reads() + 1); return message(false); }, apply: (full, expected) => { if (source() !== expected) return false; source.set(full); return true; } });
  const rows = computed(() => nativeBodyRows([source()]));
  return <View class="flex-1 bg-background p-4" style={{ paddingTop: 64 }}>
    <Button testID="media-dark" onPress={() => setColorScheme('dark')}><Text class="text-foreground">Dark</Text></Button>
    <Button testID="media-contact" onPress={() => { setColorScheme('dark'); contact.set(true); }}><Text class="text-foreground">Contact</Text></Button>
    <If when={contact()} else={<>
      <Each of={rows()}>{row => <NativeTranscriptBody row={row()} target={{ kind: 'session', id: 's', title: '', directory: '/work' }} current={active} renderCard={() => null}
        onOpenSkill={name => opened.set(name)} onOpenAttachment={file => opened.set(String(file.filename))}
        activityMaterialization={{ request: materializer.request, state: ids => { revision(); return materializer.state(ids); } }} />}</Each>
      <Text class="text-foreground">{`reads:${reads()}`}</Text><Text class="text-foreground">{`opened:${opened()}`}</Text><Text class="text-foreground">{`authority:${app.runtimeScope()?.lease ?? 'initial'}`}</Text>
      <Button testID="media-hide" onPress={() => active.set(false)}><Text class="text-foreground">Hide</Text></Button>
      <Button testID="media-renew" onPress={() => app.runtimeScope.set({ hostID: 'synthetic-media', lease: 'renewed-authority' })}><Text class="text-foreground">Renew</Text></Button>
      <Button testID="media-images-only" onPress={() => source.set(imagesOnly)}><Text class="text-foreground">Images only</Text></Button>
    </>}>
      <Text class="text-foreground">{`file-reads:${fileReads()}`}</Text>
      <NativeTranscriptBody row={contactRow} target={bot} current={active} renderCard={() => null} />
    </If>
  </View>;
}
mount(Fixture);
