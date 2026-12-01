import { mount, signal, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { NativeChangesSheet, NativeComposerChanges } from './chat-changes';
import { language } from './i18n';
import { prepareChangesFixture } from './chat-changes-fixture-bootstrap';

function ChangesFixture() {
  language.set('en');
  const open = signal(false), historical = signal(false), draft = signal(''), multi = signal(false), workspace = signal(false), preview = signal('');
  const directories = ['/root/one', '/root/two'];
  return <View class="flex-1 bg-background">
    <If when={!multi()}>
      <Input testID="changes-fixture-draft" value={draft()} onChange={event => draft.set(event.value)} />
      <NativeComposerChanges directory="/fixture" active onOpenFile={() => { throw new Error('Legacy Markdown navigation must not run'); }} />
      <Button testID="changes-fixture-workspace" onPress={() => open.set(true)}><Text>Workspace fixture</Text></Button>
      <Button testID="changes-fixture-history" onPress={() => historical.set(true)}><Text>History fixture</Text></Button>
      <NativeChangesSheet source={{ kind: 'workspace', directory: '/fixture' }} open={open()} active onClose={() => open.set(false)} />
      <NativeChangesSheet source={{ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [
        { path: 'history.ts', patch: '@@ -1 +1 @@\n-old\n+HISTORICAL_ONLY' },
        { path: 'large.ts', patch: '@@ -1 +1,20001 @@\n-old\n' + '+x\n'.repeat(20_001) },
        { path: 'thin.ts' },
      ] }} open={historical()} active onClose={() => historical.set(false)} />
      <Button testID="changes-fixture-multi" onPress={() => multi.set(true)}><Text>Multi-directory fixture</Text></Button>
    </If>
    <If when={multi()}>
      <NativeComposerChanges directory={directories[0]} workspaceDirectories={directories} active onOpenPreview={(path, _line, directory) => preview.set(`preview:${directory}:${path}`)} />
      <Button testID="changes-fixture-multi-workspace" onPress={() => workspace.set(true)}><Text>Open multi-directory workspace</Text></Button>
      <NativeChangesSheet source={{ kind: 'workspace', directory: directories[0], workspaceDirectories: directories }} open={workspace()} active onClose={() => workspace.set(false)} />
      <Text>{preview()}</Text>
    </If>
  </View>;
}
mount(() => {
  const boot = prepareChangesFixture();
  return <If when={boot.ready()} else={<Text testID="changes-fixture-boot">{boot.error() || 'Loading fixture connection'}</Text>}><ChangesFixture /></If>;
});
