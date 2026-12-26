import { cleanup, host, mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeToolRow, type NativeToolRowProps } from './transcript-tools';
import { NativeChangesSheet } from './chat-changes';
import { language } from './i18n';
import type { ChangesSource } from './chat-changes-model';
import { prepareChangesFixture } from './chat-changes-fixture-bootstrap';
import { createHost } from './tool-diff-fixture-host.js';

function Fixture() {
  language.set('en-US');
  const source = signal<ChangesSource | null>(null), active = signal(true), preview = signal('');
  const target = { kind: 'session' as const, id: 'fixture', title: 'Fixture', directory: '/fixture' };
  const peer = { ...target, remote: { hubId: 'hub', hostId: 'peer', instanceId: 'instance', scopeGeneration: 'g1' } };
  const reads = signal(0), previews = signal(0);
  const slimPatch = () => ({ id: 'slim-patch', name: 'patch', slim: !reads(), state: { status: 'completed', metadata: { files: [
    { file: '.nsh/example.ts', status: 'added', additions: 1, ...(reads() ? { patch: '@@ -0,0 +1 @@\n+EXACT_HISTORY' } : {}) },
  ] } } });
  const patch = '@@ -8,2 +8,2 @@\n same\n-old word\n+NEW_WORD\n@@ -120,1 +120,1 @@\n-old target\n+TARGET_WORD';
  const history = (path: string, body: { patch?: string; before?: string; after?: string; isBinary?: boolean }, targetLine?: number) => source.set({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', path, targetLine, files: [{ path, ...body }] });
  const openToolChanges: NativeToolRowProps['onOpenDiff'] = (path, target, files) => source.set({ kind: 'turn', directory: target.directory, sessionID: target.id, messageID: 'tool-message', path, files });
  return <View class="flex-1 bg-background p-4 gap-2">
    <Text>TOOL DIFF READY</Text>
    <Text>{`reads:${reads()} previews:${previews()}`}</Text>
    <NativeToolRow tool={{ id: 'remote-read', name: 'read', state: { status: 'completed', input: { filePath: 'docs/mockups/yuri-colors.eficy', offset: 12 } } }} target={peer} current={active} onOpenFile={(path, owner, line) => preview.set(`${owner.remote?.hostId}:${path}:${line}`)} />
    <NativeToolRow tool={{ id: 'remote-patch', name: 'apply_patch', state: { status: 'completed', metadata: { files: [{ filePath: 'docs/mockups/yuri-colors.eficy', patch, additions: 107, deletions: 0 }] } } }} target={peer} current={active} onOpenDiff={(path, owner, files) => source.set({ kind: 'turn', remote: owner.remote, directory: owner.directory, sessionID: owner.id, messageID: 'remote-message', path, files })} />
    <NativeToolRow tool={slimPatch()} target={target} current={active} materializeTool={async () => { reads.set(reads() + 1); }} onOpenDiff={(path, target, files) => {
      if (files[0]?.patch.includes('EXACT_HISTORY')) previews.set(previews() + 1);
      openToolChanges(path, target, files);
    }} />
    <NativeToolRow tool={{ id: 'edit', name: 'patch', time: { ran: 1000, completed: 4000 }, state: { status: 'completed', metadata: { files: [{ filePath: '/fixture/example.ts', patch, additions: 2, deletions: 2 }] } } }} target={target} current={active} onOpenDiff={openToolChanges} />
    <NativeToolRow tool={{ id: 'multi', name: 'patch', state: { status: 'completed', metadata: { files: [{ filePath: 'first.ts', patch: '@@ -1 +1 @@\n-old\n+FIRST_HISTORY' }, { filePath: 'other.ts', patch: '@@ -4 +4 @@\n-old\n+OTHER_HISTORY' }] } } }} target={target} current={active} onOpenDiff={openToolChanges} />
    <NativeToolRow tool={{ id: 'partial-multi', name: 'multiedit', state: { status: 'completed', metadata: { files: [{ filePath: 'thin.ts' }, { filePath: 'complete.ts', patch: '@@ -1 +1 @@\n-old\n+COMPLETE_HISTORY' }] } } }} target={target} current={active} onOpenDiff={openToolChanges} onOpenFile={path => preview.set(`file:${path}`)} />
    <NativeToolRow tool={{ id: 'grep', name: 'grep', time: { ran: 1000, completed: 4000 }, state: { status: 'completed', input: { pattern: 'word', path: '/fixture' }, output: 'fixture literal **result**' } }} target={target} current={active} />
    <NativeToolRow tool={{ id: 'failed', name: 'webfetch', state: { status: 'error', input: { url: 'https://example.invalid' }, error: 'fixture request failed' } }} target={target} current={active} />
    <NativeToolRow tool={{ id: 'live', name: 'skill', state: { status: 'running', input: { name: 'fixture' } } }} target={target} current={active} />
    <Button testID="fixture-text-pair" onPress={() => history('pair.ts', { before: 'const value = "old";\n', after: 'const value = "PAIR_NEW";\n' })}><Text>Text pair</Text></Button>
    <Button testID="fixture-target" onPress={() => history('target.ts', { patch }, 120)}><Text>Target hunk</Text></Button>
    <Button testID="fixture-delete" onPress={() => history('deleted.ts', { before: 'DELETED_ONLY', after: '' })}><Text>Deleted file</Text></Button>
    <Button testID="fixture-binary" onPress={() => history('binary.png', { isBinary: true })}><Text>Binary file</Text></Button>
    <Button testID="fixture-empty" onPress={() => history('empty.ts', { before: '', after: '' })}><Text>Empty file</Text></Button>
    <Button testID="fixture-long" onPress={() => history('long.ts', { before: Array.from({ length: 2000 }, (_, i) => `old ${i}`).join('\n'), after: Array.from({ length: 2000 }, (_, i) => `new ${i}`).join('\n') })}><Text>Long file</Text></Button>
    <Button testID="fixture-expire" onPress={() => active.set(false)}><Text>Expire</Text></Button>
    <Text>{preview()}</Text>
    <If when={!!source()}><NativeChangesSheet source={source()!} open active={active()} onClose={() => source.set(null)} onOpenPreview={(path, line) => preview.set(`preview:${path}:${line}`)} /></If>
  </View>;
}
mount(() => {
  if (!host.available()) {
    const { call, available } = host;
    const fixture = createHost();
    host.available = () => true;
    host.call = async <T,>(name: string, input?: unknown) => fixture.call(name, input) as T;
    cleanup(() => { host.call = call; host.available = available; });
  }
  const boot = prepareChangesFixture();
  return <If when={boot.ready()} else={<Text testID="tool-diff-fixture-boot">{boot.error() || 'Loading fixture connection'}</Text>}><Fixture /></If>;
});
