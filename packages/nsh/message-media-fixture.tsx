import { cleanup, computed, host, mount, setColorScheme, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { messageFrom } from './model';
import { nativeBodyRows } from './transcript-body-model';
import { NativeTranscriptBody } from './transcript-body';
import { createActivityMaterializer } from './transcript-materialization';
import { app } from './state';
import { nativeMarkdownLink } from './attachment-presentation';
import { SessionResourceSheet } from './resource-navigation';
import { ResourcePreview } from './resources';

const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAA3UlEQVR4nO3QMQ0CAQBFsfOCDWzghRkvOGDBBjYwgQeW9y9pUgU9Lo/X6Xzf19M58jXRu/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7zo+t9vpXJ/30xEtWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl87Q8/tHfGiUSW6AgAAAAASUVORK5CYII=';
const message = (slim: boolean) => messageFrom({ id: 'media-user', type: 'user', content: [
  { id: 'text', type: 'text', text: '使用 [skill:review] 看看 [/work/photo.png] 和 [/work/sample.png]。' },
  { id: 'file', type: 'file', filename: 'photo.png', mime: 'image/png', ...(slim ? { slim: true } : { url: pixel }) },
  { id: 'note', type: 'file', filename: 'notes.txt', mime: 'text/plain', url: 'file:///work/notes.txt' },
  { id: 'sample', type: 'file', filename: 'sample.png', mime: 'image/png', url: pixel },
] })!;
const remoteTarget = { kind: 'session' as const, id: 's', title: '', directory: '/work', remote: { hubId: 'hub', hostId: 'peer', instanceId: 'remote-instance' } };
const remoteUser = messageFrom({ id: 'remote-user', type: 'user', content: [
  { id: 'text', type: 'text', text: '[skill:review] [Remote path](file:///work/private.txt)\n\n![remote-markdown-file](../sibling/verification/preview.jpg)\n\n<img src="file:///work/private.png">' },
  { id: 'file', type: 'file', filename: 'remote-attachment.png', mime: 'image/png', url: '/api/fs/serve/work/my%20image.png' },
  { id: 'embedded', type: 'file', filename: 'remote-embedded.png', mime: 'image/png', url: pixel },
  { id: 'card', type: 'card', cardType: 'session', sessionID: 'child', title: 'Remote card' },
] })!;
const remoteTask = messageFrom({ id: 'remote-task', type: 'assistant', finish: 'stop', content: [
  { id: 'task', type: 'tool', name: 'task', state: { status: 'completed', metadata: { sessionId: 'child' }, output: 'Remote task output\n\n![remote-task-file](/work/my%20image.png)' } },
] })!;
const remoteHtml = messageFrom({ id: 'remote-html', type: 'assistant', finish: 'stop', content: [
  { id: 'html', type: 'text', text: '## 实际运行效果\n\n<img src="../counter-vip/verification/vip-avatars-entry.jpg" width="360" />' },
] })!;
const linkScope = { hostID: 'synthetic-media', lease: 'renewed-authority' };
const linkSession = { kind: 'session' as const, id: 'link-session', title: '', directory: '/work' };
const linkBot = { ...linkSession, kind: 'assistant' as const, id: 'link-bot' };
const linkRow = (id: string, markdown: string, assistantID?: string) => nativeBodyRows([messageFrom({ id, type: 'assistant', finish: 'stop', content: [
  { type: 'text', text: markdown },
] })!], [], assistantID)[0]!;
const fileLinkRow = linkRow('link-file', 'Plain reply\n\n[Open source](/work/project.tsx:641)');
const imageLinkRow = linkRow('link-image', '[Open photo](file:///work/my%20image.png)', linkBot.id);
const mediaLinkRow = linkRow('link-media', '[Open MP4](./clip.mp4)\n\n[Open MP3](/work/song.mp3)');
const toolImagePath = '/private/var/folders/fixture/screenshot.png';
const toolImage = (mode: 'embedded' | 'slim' | 'path') => messageFrom({ id: 'tool-image-reply', type: 'assistant', finish: 'stop', content: [
  { id: 'read-screenshot', type: 'tool', tool: 'read', ...(mode === 'slim' ? { slim: true } : {}), state: { status: 'completed', input: { filePath: toolImagePath }, ...(mode === 'embedded' ? { content: [
    { type: 'text', text: 'Image read successfully' }, { type: 'file', uri: pixel, mime: 'image/png', name: toolImagePath },
  ] } : {}) } },
] })!;

function ReadImageFixture(props: { remote: boolean; pathOnly: boolean }) {
  const source = signal(toolImage(props.remote ? 'slim' : props.pathOnly ? 'path' : 'embedded'));
  const fills = signal(0), revision = signal(0), opened = signal(''), preview = signal<string | null>(null);
  const target = props.remote ? remoteTarget : linkSession;
  const materializer = createActivityMaterializer({ current: () => true, message: source, changed: () => revision.set(revision() + 1),
    read: async () => { fills.set(fills() + 1); return toolImage('embedded'); },
    apply: (full, expected) => { if (source() !== expected) return false; source.set(full); return true; } });
  const row = computed(() => nativeBodyRows([source()])[0]!);
  return <>
    <Text>{`fills:${fills()}`}</Text><Text>{`opened:${opened()}`}</Text>
    <NativeTranscriptBody row={row()} target={target} current={() => true} activityChoice renderCard={() => null}
      activityMaterialization={{ request: materializer.request, state: ids => { revision(); return materializer.state(ids); } }}
      onOpenFile={path => opened.set(path)} onOpenReadImageFile={path => preview.set(path)} />
    <If when={preview()}>{path => <SessionResourceSheet directory="/private/var/folders/fixture" path={path()} expectedHost={linkScope} onClose={() => preview.set(null)} />}</If>
  </>;
}

function LinkFixture() {
  const preview = signal<{ path: string; line?: number } | null>(null);
  function open(href: string, target: typeof linkSession | typeof linkBot) {
    const link = nativeMarkdownLink(href, target, linkScope.hostID);
    if (link?.kind === 'file') preview.set(link);
  }
  return <View testID="media-link-surface" class="gap-2" onPress={() => {}}>
    <NativeTranscriptBody row={fileLinkRow} target={linkSession} current={() => true} renderCard={() => null} onOpenLink={href => open(href, linkSession)} />
    <NativeTranscriptBody row={imageLinkRow} target={linkBot} current={() => true} renderCard={() => null} onOpenLink={href => open(href, linkBot)} />
    <NativeTranscriptBody row={mediaLinkRow} target={linkSession} current={() => true} renderCard={() => null} onOpenLink={href => open(href, linkSession)} />
    <If when={preview()}>{file => <SessionResourceSheet directory="/work" path={file().path} targetLine={file().line} expectedHost={linkScope} onClose={() => preview.set(null)} />}</If>
  </View>;
}

/** Production message/attachment/preview components with synthetic exact-fill and Host responses. */
function Fixture() {
  const source = signal(message(true)), active = signal(true), opened = signal(''), revision = signal(0), reads = signal(0);
  const contact = signal(false), remote = signal(false), tool = signal(false), remoteCalls = signal(0);
  const html = signal(false), streaming = signal(false);
  const links = signal(false), markdownFile = signal(false), brokenInline = signal(false), mediaPresented = signal('');
  const readImage = signal<'embedded' | 'remote' | 'path' | null>(null), imageLeaseCount = signal('0/0');
  const imageLeases = new Set<string>();
  let issuedImageLeases = 0;
  const fileReads = signal(0);
  const holdImage = signal(false);
  let finishImageRead: ((result: 'loaded' | 'failed') => void) | undefined;
  const originalCall = host.call, originalAvailable = host.available;
  host.available = () => true;
  host.call = async function <T>(name: string, data?: unknown, options?: { timeout?: number }): Promise<T> {
    if (remote() && (name.startsWith('resources.') || name.startsWith('runtime.'))) {
      const request = data as { path?: string; lease?: string; expectedHost?: typeof linkScope; source?: { kind: string; path: string; directory: string; target: typeof remoteTarget.remote } };
      const src = request.source;
      if (name === 'resources.read' && !request.path && request.expectedHost?.lease === linkScope.lease && src?.kind === 'remoteFile'
          && src.target?.hubId === 'hub' && src.target.hostId === 'peer' && src.target.instanceId === 'remote-instance'
          && ((src.directory === '/work' && ['/work/my image.png', '/work/private.png'].includes(src.path)) || (src.directory === '/sibling/verification' && src.path === '/sibling/verification/preview.jpg') || (src.directory === '/counter-vip/verification' && src.path === '/counter-vip/verification/vip-avatars-entry.jpg'))) {
        fileReads.set(fileReads() + 1);
        return { kind: 'image', lease: `fixture-remote:${fileReads()}`, thumbnail: pixel, width: 120, height: 80 } as T;
      }
      if ((name === 'resources.close' || name === 'resources.release') && request.lease?.startsWith('fixture-remote:')) return true as T;
      remoteCalls.set(remoteCalls() + 1);
      throw new Error('Unexpected local bridge call from remote media');
    }
    if (name === 'resources.read') {
      const request = data as { path?: string; source?: { url?: string }; expectedHost?: { lease: string } };
      if (request.expectedHost?.lease === linkScope.lease) {
        if (request.path === toolImagePath) {
          const lease = `fixture-read-image:${++issuedImageLeases}`;
          imageLeases.add(lease);
          imageLeaseCount.set(`${imageLeases.size}/${issuedImageLeases}`);
          return { kind: 'image', lease, thumbnail: pixel, width: 120, height: 80 } as T;
        }
        if (request.path === '/work/docs/readme.md') return { kind: 'text', lease: 'fixture-markdown', size: 100,
          text: '[Relative MP4](./clip.mp4?version=1)\n\n[HTTPS MP3](https://media.example.invalid/song.mp3)' } as T;
        if (request.path === '/work/clip.mp4' || request.path === '/work/docs/clip.mp4') return { kind: 'video', lease: `fixture:${request.path}`, preview: 'avkit', size: 256 } as T;
        if (request.path === '/work/song.mp3') return { kind: 'audio', lease: 'fixture:/work/song.mp3', preview: 'avkit', size: 256 } as T;
        if (request.source?.url === 'https://media.example.invalid/song.mp3') return { kind: 'audio', lease: 'fixture:https-mp3', preview: 'avkit', size: 256 } as T;
      }
      if (links() && request.path === '/work/project.tsx' && request.expectedHost?.lease === linkScope.lease) {
        const text = '// Source preview fixture\n'.repeat(640) + 'export const target = <Chip label="Focused source line" count={42} />;\n' + '// Following source line\n'.repeat(30);
        return { kind: 'text', lease: 'fixture-source', text, size: text.length } as T;
      }
      if (request.path !== '/work/my image.png' || request.expectedHost?.lease !== 'renewed-authority') throw new Error('Unexpected fixture read');
      fileReads.set(fileReads() + 1);
      if (holdImage() && await new Promise<'loaded' | 'failed'>(resolve => { finishImageRead = resolve; }) === 'failed') throw new Error('Fixture image read failed');
      return { kind: 'image', lease: 'fixture-image', thumbnail: pixel, width: 120, height: 80 } as T;
    }
    if (name === 'resources.present') {
      const request = data as { lease: string; action: string };
      if (request.action !== 'preview' || options?.timeout !== 0) throw new Error('Unexpected media presentation');
      mediaPresented.set(request.lease);
      return { completed: false } as T;
    }
    if (name === 'resources.release' && imageLeases.delete((data as { lease: string }).lease)) imageLeaseCount.set(`${imageLeases.size}/${issuedImageLeases}`);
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
  const brokenInlineRow = nativeBodyRows([messageFrom({
    id: 'broken-inline-user',
    type: 'user',
    content: [{ type: 'text', text: '你给我随便返回一个\n![broken](/work/missing.png)\n图片地址我实时' }],
  })!])[0]!;
  const materializer = createActivityMaterializer({ current: active, message: () => source(), changed: () => revision.set(revision() + 1),
    read: async () => { reads.set(reads() + 1); return message(false); }, apply: (full, expected) => { if (source() !== expected) return false; source.set(full); return true; } });
  const rows = computed(() => nativeBodyRows([source()]));
  const remoteRow = computed(() => nativeBodyRows(html() ? [remoteHtml] : tool() ? [remoteUser, remoteTask] : [remoteUser]).at(-1)!);
  return <View class="flex-1 bg-background p-4" style={{ paddingTop: 64 }}>
    <Button testID="media-dark" onPress={() => setColorScheme('dark')}><Text class="text-foreground">Dark</Text></Button>
    <Button testID="media-contact" onPress={() => { setColorScheme('dark'); contact.set(true); }}><Text class="text-foreground">Contact</Text></Button>
    <If when={contact()} else={<Button testID="media-hold-image" onPress={() => { app.runtimeScope.set(linkScope); holdImage.set(true); contact.set(true); }}><Text>Hold contact image</Text></Button>}>
      <If when={holdImage()}><View class="flex-row gap-2">
        <Button testID="media-complete-image" onPress={() => finishImageRead?.('loaded')}><Text>Complete image read</Text></Button>
        <Button testID="media-fail-image" onPress={() => finishImageRead?.('failed')}><Text>Fail image read</Text></Button>
      </View></If>
    </If>
    <Button testID="media-remote" onPress={() => { app.runtimeScope.set({ hostID: 'synthetic-media', lease: 'renewed-authority' }); remote.set(true); }}><Text>Remote</Text></Button>
    <Button testID="media-remote-html" onPress={() => { app.runtimeScope.set(linkScope); html.set(true); remote.set(true); }}><Text>Remote HTML</Text></Button>
    <Button testID="media-links" onPress={() => { app.runtimeScope.set(linkScope); links.set(true); }}><Text class="text-foreground">Links</Text></Button>
    <Button testID="media-markdown-file" onPress={() => { app.runtimeScope.set(linkScope); markdownFile.set(true); }}><Text class="text-foreground">Markdown file</Text></Button>
    <Button testID="media-broken-inline" onPress={() => { app.runtimeScope.set(linkScope); brokenInline.set(true); }}><Text class="text-foreground">Broken inline image</Text></Button>
    <Text>{`presented:${mediaPresented()}`}</Text>
    <View class="flex-row gap-2">
      <Button testID="media-read-image" onPress={() => { app.runtimeScope.set(linkScope); readImage.set('embedded'); }}><Text>Read image</Text></Button>
      <Button testID="media-read-image-remote" onPress={() => { app.runtimeScope.set(linkScope); readImage.set('remote'); }}><Text>Remote Read</Text></Button>
      <Button testID="media-read-image-path" onPress={() => { app.runtimeScope.set(linkScope); readImage.set('path'); }}><Text>Read path</Text></Button>
    </View>
    <If when={readImage()} else={<If when={brokenInline()} else={<If when={markdownFile()} else={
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
      <Text>{`remote-calls:${remoteCalls()}`}</Text><Text>{`opened:${opened()}`}</Text><Text>{`remote-reads:${fileReads()}`}</Text>
      <Button testID="media-remote-tool" onPress={() => tool.set(true)}><Text>Remote tool</Text></Button>
      <If when={html()}><Button testID="media-stream-toggle" onPress={() => streaming.set(!streaming())}><Text>{streaming() ? 'Streaming' : 'Settled'}</Text></Button></If>
      <NativeTranscriptBody row={remoteRow()} target={remoteTarget} current={active} activityChoice streaming={streaming()}
        renderCard={() => <Text>Local card mounted</Text>} onOpenLink={() => opened.set('link')} onOpenSkill={() => opened.set('skill')}
        onOpenAttachment={() => opened.set('attachment')} onOpenChat={() => opened.set('child')}
        onOpenFile={() => opened.set('file')} childExecuting={() => { throw new Error('Unexpected local child lookup'); }} />
    </If>
    }><LinkFixture /></If>
    }><View testID="media-markdown-surface" class="flex-1" onPress={() => {}}><ResourcePreview directory="/work" path="/work/docs/readme.md" /></View></If>
    }><View testID="media-broken-inline-col" style={{ width: 260 }}><NativeTranscriptBody row={brokenInlineRow} target={linkSession} current={active} containerWidth={() => 260} renderCard={() => null} /></View></If>}>
      <Text>{`image-leases:${imageLeaseCount()}`}</Text>
      <Each of={[readImage()]}>{mode => <ReadImageFixture remote={mode() === 'remote'} pathOnly={mode() === 'path'} />}</Each>
    </If>
  </View>;
}
mount(Fixture);
