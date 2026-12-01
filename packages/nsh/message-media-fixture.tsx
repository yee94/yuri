import { cleanup, computed, host, mount, setColorScheme, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { messageFrom } from './model';
import { nativeBodyRows } from './transcript-body-model';
import { NativeTranscriptBody } from './transcript-body';
import { createActivityMaterializer } from './transcript-materialization';
import { app } from './state';
import { nativeMarkdownLink } from './attachment-presentation';
import { SessionResourceSheet } from './resource-navigation';

const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAA3UlEQVR4nO3QMQ0CAQBFsfOCDWzghRkvOGDBBjYwgQeW9y9pUgU9Lo/X6Xzf19M58jXRu/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7zo+t9vpXJ/30xEtWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl87Q8/tHfGiUSW6AgAAAAASUVORK5CYII=';
const message = (slim: boolean) => messageFrom({ id: 'media-user', type: 'user', content: [
  { id: 'text', type: 'text', text: '使用 [skill:review] 看看 [/work/photo.png] 和 [/work/sample.png]。' },
  { id: 'file', type: 'file', filename: 'photo.png', mime: 'image/png', ...(slim ? { slim: true } : { url: pixel }) },
  { id: 'note', type: 'file', filename: 'notes.txt', mime: 'text/plain', url: 'file:///work/notes.txt' },
  { id: 'sample', type: 'file', filename: 'sample.png', mime: 'image/png', url: pixel },
] })!;
const remoteTarget = { kind: 'session' as const, id: 's', title: '', directory: '/work', remote: { hubId: 'hub', hostId: 'peer', instanceId: 'remote-instance' } };
const remoteUser = messageFrom({ id: 'remote-user', type: 'user', content: [
  { id: 'text', type: 'text', text: '[skill:review] [Remote path](file:///work/private.txt)\n\n![remote-markdown-file](file:///work/my%20image.png)\n\n<img src="file:///work/private.png">' },
  { id: 'file', type: 'file', filename: 'remote-attachment.png', mime: 'image/png', url: '/api/fs/serve/work/my%20image.png' },
  { id: 'embedded', type: 'file', filename: 'remote-embedded.png', mime: 'image/png', url: pixel },
  { id: 'card', type: 'card', cardType: 'session', sessionID: 'child', title: 'Remote card' },
] })!;
const remoteTask = messageFrom({ id: 'remote-task', type: 'assistant', finish: 'stop', content: [
  { id: 'task', type: 'tool', name: 'task', state: { status: 'completed', metadata: { sessionId: 'child' }, output: 'Remote task output\n\n![remote-task-file](/work/my%20image.png)' } },
] })!;
const linkScope = { hostID: 'synthetic-media', lease: 'renewed-authority' };
const linkSession = { kind: 'session' as const, id: 'link-session', title: '', directory: '/work' };
const linkBot = { ...linkSession, kind: 'assistant' as const, id: 'link-bot' };
const linkRow = (id: string, markdown: string, assistantID?: string) => nativeBodyRows([messageFrom({ id, type: 'assistant', finish: 'stop', content: [
  { type: 'text', text: markdown },
] })!], [], assistantID)[0]!;
const fileLinkRow = linkRow('link-file', 'Plain reply\n\n[Open source](/work/project.ts:2)');
const imageLinkRow = linkRow('link-image', '[Open photo](file:///work/my%20image.png)', linkBot.id);

function LinkFixture() {
  const preview = signal<{ path: string; line?: number } | null>(null);
  function open(href: string, target: typeof linkSession | typeof linkBot) {
    const link = nativeMarkdownLink(href, target, linkScope.hostID);
    if (link?.kind === 'file') preview.set(link);
  }
  return <View testID="media-link-surface" class="gap-2" onPress={() => {}}>
    <NativeTranscriptBody row={fileLinkRow} target={linkSession} current={() => true} renderCard={() => null} onOpenLink={href => open(href, linkSession)} />
    <NativeTranscriptBody row={imageLinkRow} target={linkBot} current={() => true} renderCard={() => null} onOpenLink={href => open(href, linkBot)} />
    <If when={preview()}>{file => <SessionResourceSheet directory="/work" path={file().path} targetLine={file().line} expectedHost={linkScope} onClose={() => preview.set(null)} />}</If>
  </View>;
}

/** Production message/attachment/preview components with synthetic exact-fill and Host responses. */
function Fixture() {
  const source = signal(message(true)), active = signal(true), opened = signal(''), revision = signal(0), reads = signal(0);
  const contact = signal(false), remote = signal(false), tool = signal(false), remoteCalls = signal(0);
  const links = signal(false);
  const fileReads = signal(0);
  const originalCall = host.call, originalAvailable = host.available;
  host.available = () => true;
  host.call = async function <T>(name: string, data?: unknown, options?: { timeout?: number }): Promise<T> {
    if (remote() && (name.startsWith('resources.') || name.startsWith('runtime.'))) {
      remoteCalls.set(remoteCalls() + 1);
      throw new Error('Unexpected local bridge call from remote media');
    }
    if (name === 'resources.read') {
      const request = data as { path?: string; expectedHost?: { lease: string } };
      if (links() && request.path === '/work/project.ts' && request.expectedHost?.lease === linkScope.lease) {
        return { kind: 'text', lease: 'fixture-source', text: 'First line\nFocused source line', size: 30 } as T;
      }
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
    { type: 'text', text: `![Second preview](${pixel})` },
  ] })!;
  const imagesOnly = messageFrom({ id: 'media-images', type: 'user', content: Array.from({ length: 4 }, (_, index) => ({
    id: `image-${index}`, type: 'file', filename: `image-${index}.png`, mime: 'image/png', url: pixel,
  })) })!;
  const contactRow = nativeBodyRows([reply], [], bot.id)[0]!;
  const materializer = createActivityMaterializer({ current: active, message: () => source(), changed: () => revision.set(revision() + 1),
    read: async () => { reads.set(reads() + 1); return message(false); }, apply: (full, expected) => { if (source() !== expected) return false; source.set(full); return true; } });
  const rows = computed(() => nativeBodyRows([source()]));
  const remoteRow = computed(() => nativeBodyRows(tool() ? [remoteUser, remoteTask] : [remoteUser]).at(-1)!);
  return <View class="flex-1 bg-background p-4" style={{ paddingTop: 64 }}>
    <Button testID="media-dark" onPress={() => setColorScheme('dark')}><Text class="text-foreground">Dark</Text></Button>
    <Button testID="media-contact" onPress={() => { setColorScheme('dark'); contact.set(true); }}><Text class="text-foreground">Contact</Text></Button>
    <Button testID="media-remote" onPress={() => { app.runtimeScope.set({ hostID: 'synthetic-media', lease: 'renewed-authority' }); remote.set(true); }}><Text>Remote</Text></Button>
    <Button testID="media-links" onPress={() => { app.runtimeScope.set(linkScope); links.set(true); }}><Text class="text-foreground">Links</Text></Button>
    <If when={links()} else={
    <If when={remote()} else={<If when={contact()} else={<>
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
    </If>}>
      <Text>{`remote-calls:${remoteCalls()}`}</Text><Text>{`opened:${opened()}`}</Text>
      <Button testID="media-remote-tool" onPress={() => tool.set(true)}><Text>Remote tool</Text></Button>
      <NativeTranscriptBody row={remoteRow()} target={remoteTarget} current={active} activityChoice
        renderCard={() => <Text>Local card mounted</Text>} onOpenLink={() => opened.set('link')} onOpenSkill={() => opened.set('skill')}
        onOpenAttachment={() => opened.set('attachment')} onOpenChat={() => opened.set('child')}
        onOpenFile={() => opened.set('file')} childExecuting={() => { throw new Error('Unexpected local child lookup'); }} />
    </If>
    }><LinkFixture /></If>
  </View>;
}
mount(Fixture);
