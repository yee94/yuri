import { cleanup, host, mount, signal, View, Text } from 'nsh';
import { Button, NavPage, NavStack, createNavStack } from 'nsh/base';
import { ResourceFilesPage, ResourcePreviewPage, SessionResourceSheet } from './resource-navigation';
import { native } from './runtime';
import { app } from './state';
import { language } from './i18n';

/** Synthetic headless navigation only; no WK component, Host or device runs. */
function ResourceNavigationFixture() {
  language.set('en');
  const receipt = Object.freeze({ hostID: 'resource-route-fixture', lease: '00000000-0000-4000-8000-000000000001' });
  app.runtimeScope.set(receipt);
  cleanup(host.on('resource.fixture.expire', () => app.runtimeScope.set({ ...receipt, lease: '00000000-0000-4000-8000-000000000002' })));
  const nav = createNavStack<'home' | 'files' | 'workspace' | 'preview' | 'markdown' | 'markdown-images'>(['home']), audit = signal('');
  const sheetPath = signal<string | null>(null);
  const workspaceSheet = signal(false);
  const members = signal(['/fixture', '/other/fixture', '/fixture/']);
  async function control(fixtureAction: string) { audit.set(JSON.stringify(await native('resources.present', { fixtureAction }))); }
  return <View class="flex-1">
    <View class="flex-row flex-wrap gap-2"><Button testID="route-open-files" onPress={() => nav.push('files')}><Text>Files</Text></Button><Button testID="route-open-preview" onPress={() => nav.push('preview')}><Text>Preview</Text></Button>
      <Button testID="route-open-markdown" onPress={() => nav.push('markdown')}><Text>Markdown</Text></Button>
      <Button testID="route-open-workspace" onPress={() => nav.push('workspace')}><Text>Workspace files</Text></Button>
      <Button testID="route-open-workspace-sheet" onPress={() => workspaceSheet.set(true)}><Text>Workspace sheet</Text></Button>
      <Button testID="route-change-members" onPress={() => members.set(['/fixture', '/unlisted'])}><Text>Change members</Text></Button>
      <Button testID="route-expire-scope" onPress={() => { void control('expire-on-primary'); }}><Text>Expire scope</Text></Button>
      <Button testID="route-release-search" onPress={() => { void control('release-search'); }}><Text>ACK search</Text></Button>
      <Button testID="route-open-sheet" onPress={() => sheetPath.set('/fixture/note.md')}><Text>Session file</Text></Button>
      <Button testID="route-open-image-sheet" onPress={() => sheetPath.set('/fixture/docs/images.md')}><Text>Session Markdown images</Text></Button>
      <Button testID="route-open-image-page" onPress={() => nav.push('markdown-images')}><Text>Standalone Markdown images</Text></Button>
      <Button testID="route-open-files-sheet" onPress={() => sheetPath.set('')}><Text>Session files</Text></Button>
      <Button testID="route-fail-close" onPress={() => { void control('fail-next'); }}><Text>Fail close</Text></Button><Button testID="route-inspect" onPress={() => { void control('inspect'); }}><Text>Inspect</Text></Button><Button testID="route-release-close" onPress={() => { void control('release'); }}><Text>ACK close</Text></Button></View>
    <Text testID="route-audit">{audit()}</Text>
    <NavStack state={nav} class="flex-1">{route => route === 'home' ? <NavPage title="Synthetic resource navigation"><Text testID="route-home">Resource route home</Text></NavPage>
      : route === 'files' ? <ResourceFilesPage title="Files" directory="/fixture" path="/fixture/source.ts" expectedHost={receipt} active={nav.routes().at(-1) === route} onClose={() => nav.pop()} />
      : route === 'workspace' ? <ResourceFilesPage title="Workspace files" directory="/fixture" workspaceDirectories={members()} expectedHost={receipt} active={nav.routes().at(-1) === route} onClose={() => nav.pop()} />
      : route === 'markdown-images' ? <ResourcePreviewPage title="images.md" directory="/fixture" path="/fixture/docs/images.md" expectedHost={receipt} active={nav.routes().at(-1) === route} onClose={() => nav.pop()} />
        : <ResourcePreviewPage title={route === 'markdown' ? 'note.md' : 'source.ts'} directory="/fixture" path={route === 'markdown' ? '/fixture/note.md' : '/fixture/source.ts'} expectedHost={receipt} active={nav.routes().at(-1) === route} onClose={() => nav.pop()} />}</NavStack>
    <Each of={sheetPath() === null ? [] : [sheetPath()!]}>{path => <SessionResourceSheet directory="/fixture" path={path() || undefined} sessionId="session-fixture" expectedHost={receipt}
      onClose={() => sheetPath.set(null)} onOpen={value => sheetPath.set(value)} />}</Each>
    <If when={workspaceSheet()}><SessionResourceSheet directory="/other/fixture" expectedHost={receipt} workspaceDirectories={members()} sessionId="session-fixture" onClose={() => workspaceSheet.set(false)} /></If>
  </View>;
}
mount(ResourceNavigationFixture);
