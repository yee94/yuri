import { host, mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { ProjectsHome } from './projects';
import { projectsAttention } from './projects-attention';
import { app, epoch, loadConnections, observeRuntime } from './state';
import { language } from './i18n';
import { request } from './runtime';
import { sessionsFrom } from './model';

function ProjectsAttentionFixture() {
  language.set('en');
  observeRuntime(() => {});
  const ready = signal(false), audit = signal('');
  void loadConnections().then(async () => {
    app.projects.set([{ id: 'fixture', name: 'Attention fixture', path: '/fixture/repo' }]);
    app.sessions.set(sessionsFrom(await request('/api/yuri/session-index')));
    ready.set(true);
  });
  const scope = () => JSON.stringify([epoch(), app.connection()?.id]);
  return <View class="flex-1">
    <Text>{ready() ? 'Attention catalog ready' : ''}</Text>
    <Each of={['question', 'permission', 'fail', 'recover', 'audit']}>{action => <Button testID={`attention-fixture-${action()}`} onPress={() => { void host.call('projects.attention.fixture', { action: action() }).then(value => { if (action() === 'audit') audit.set(JSON.stringify(value)); }); }}><Text>{action()}</Text></Button>}</Each>
    <Text>{audit()}</Text>
    <If when={ready()}><ProjectsHome onOpenChat={target => projectsAttention.setViewedSession(scope(), target.id)} onOpenProject={() => {}} onOpenFiles={() => {}} onOpenChanges={() => {}} onAddProject={() => {}} onEditProject={() => {}} /></If>
  </View>;
}
mount(ProjectsAttentionFixture);
