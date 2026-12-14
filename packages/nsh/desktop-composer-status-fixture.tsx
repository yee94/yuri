import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { prepareChangesFixture } from './chat-changes-fixture-bootstrap';
import { createNativeChatStatusPopovers } from './chat-tasks';
import type { NativeTask } from './chat-tasks-model';
import { DesktopComposerStatus } from './desktop-composer-status';
import { desktopBumpGitStatus, desktopRevalidateGitStatus, desktopState } from './desktop-state';
import { DesktopGitDirectoryChanges } from './desktop-workbench';
import { language } from './i18n';
import { captureHostRequest } from './state';

const directories = ['/root/one', '/root/two'];
const plan: NativeTask[] = [
  { content: 'Read the code', status: 'completed', priority: 'medium' },
  { content: 'Wire the composer', status: 'in_progress', priority: 'medium' },
  { content: 'Run the checks', status: 'pending', priority: 'medium' },
];

function Fixture() {
  language.set('en');
  const popovers = createNativeChatStatusPopovers();
  const todos = signal<readonly NativeTask[]>(plan), repos = signal(true), working = signal(false), sidebar = signal(false), multiSidebar = signal(false), trayOpen = signal(false);
  const request = captureHostRequest(), addFile = () => request('/api/fixture/add-file', 'POST', {}), commitExternal = () => request('/api/fixture/commit-external', 'POST', {});
  const target = () => ({ kind: 'session' as const, id: 's', title: 'Fixture', directory: repos() ? directories[0] : '/clean' });
  const opened = () => desktopState.contextTabs().map(tab => tab.id).join(',');
  return <View class="flex-1 bg-background justify-end" style={{ padding: 24 }}>
    <Button testID="fixture-finish-tasks" onPress={() => todos.set(plan.map(item => ({ ...item, status: 'completed' })))}><Text>Finish tasks</Text></Button>
    <Button testID="fixture-clean-repo" onPress={() => repos.set(false)}><Text>Clean repository</Text></Button>
    <Button testID="fixture-add-file" onPress={() => { void addFile(); }}><Text>Add file</Text></Button>
    <Button testID="fixture-commit-external" onPress={() => { void commitExternal(); }}><Text>Commit external</Text></Button>
    <Button testID="fixture-revalidate" onPress={() => desktopRevalidateGitStatus(undefined, true)}><Text>Window refocus</Text></Button>
    <Button testID="fixture-turn" onPress={() => working.set(!working())}><Text>{working() ? 'Settle turn' : 'Start turn'}</Text></Button>
    <Button testID="fixture-bump" onPress={desktopBumpGitStatus}><Text>Diff tab write</Text></Button>
    <Button testID="fixture-git-sidebar" onPress={() => sidebar.set(true)}><Text>Git sidebar</Text></Button>
    <Button testID="fixture-git-sidebar-multi" onPress={() => multiSidebar.set(true)}><Text>Multi-repo Git sidebar</Text></Button>
    <Button testID="fixture-tray" onPress={() => trayOpen.set(!trayOpen())}><Text>{trayOpen() ? 'Close tray' : 'Open tray'}</Text></Button>
    <If when={sidebar()}><View style={{ height: 320 }}><DesktopGitDirectoryChanges directory="/root/two" /></View></If>
    <If when={multiSidebar()}><View style={{ height: 500 }}><DesktopGitDirectoryChanges directory="/root/one" workspaceDirectories={directories} /></View></If>
    <Text testID="fixture-popover">{`popover:${popovers.opened() ?? 'none'}`}</Text>
    <Text testID="fixture-tabs">{`tabs:${opened()}`}</Text>
    <Each of={[target()]} key={t => t.directory}>{t => (
      <DesktopComposerStatus target={t()} workspaceDirectories={repos() ? directories : []} active todos={todos()} liveWorking={working()} popovers={popovers} trayOpen={trayOpen()} />
    )}</Each>
  </View>;
}

mount(() => {
  const boot = prepareChangesFixture();
  return <If when={boot.ready()} else={<Text testID="changes-fixture-boot">{boot.error() || 'Loading fixture connection'}</Text>}><Fixture /></If>;
});
