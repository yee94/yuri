import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { ProjectsHome } from './projects';
import { app, captureHostRequest, observeRuntime, runtimeLifecycle } from './state';
import { language } from './i18n';
import { projectsFixtureAdmission } from './tests/projects-fixture-admission';
import { sessionsFrom } from './model';

function WorkLifecycleFixture() {
  runtimeLifecycle();
  return <Button testID="fixture-tasks-start-without-index" onPress={() => { void captureHostRequest()('/fixture/projects-task-start-without-index'); }}><Text>Start unindexed tasks</Text></Button>;
}

function ProjectsFixture() {
  const opened = signal(''), targetDirectory = signal(''), switched = signal(''), visible = signal(true), audit = signal(''), restoreAudit = signal('');
  const settleAudit = signal('');
  const workLifecycle = signal(false);
  language.set('en');
  const admission = projectsFixtureAdmission(() => app.projects.set([{ id: 'p', name: 'Native projects fixture', path: '/repo' }]));
  observeRuntime(() => {});
  async function completeTask(productEvent = false) {
    const request = captureHostRequest();
    app.sessions.set(sessionsFrom(await request('/api/yuri/session-index')));
    await request(productEvent ? '/fixture/projects-task-complete-product' : '/fixture/projects-task-complete');
  }
  return <If when={admission.ready()} else={<Text>{admission.error() || 'Loading Projects fixture connection'}</Text>}>
    <View class="flex-1 flex-col">
      <Button testID="fixture-projects-tab" onPress={() => visible.set(!visible())}><Text>Toggle Projects tab</Text></Button>
      <Button testID="fixture-projects-audit" onPress={() => {
        const request = captureHostRequest();
        void request('/fixture/projects-read-count').then(value => audit.set(String(value)));
        void request('/fixture/projects-restore-audit').then(value => restoreAudit.set(String(value)));
        void request('/fixture/projects-settle-audit').then(value => settleAudit.set(String(value)));
      }}><Text>Audit directory reads</Text></Button>
      <Button testID="fixture-tasks-complete" onPress={() => { void completeTask(); }}><Text>Complete task</Text></Button>
      <Button testID="fixture-tasks-complete-product" onPress={() => { void completeTask(true); }}><Text>Complete task via product stream</Text></Button>
      <Button testID="fixture-tasks-enable-paging" onPress={() => { void captureHostRequest()('/fixture/projects-enable-paging'); }}><Text>Enable task paging</Text></Button>
      <If when={workLifecycle()} else={<Button testID="fixture-enable-work-lifecycle" onPress={() => workLifecycle.set(true)}><Text>Enable work lifecycle</Text></Button>}><WorkLifecycleFixture /></If>
      <Text>{audit()}</Text>
      <View class="flex-1" style={{ display: visible() ? 'flex' : 'none' }}>
        <ProjectsHome active={visible()} onOpenChat={target => { opened.set(target.title); targetDirectory.set(target.directory); }}
          onOpenProject={() => {}} onOpenFiles={() => {}} onOpenChanges={() => {}} onAddProject={() => opened.set('Add project requested')} onEditProject={() => {}}
          onOpenArchivedSessions={() => opened.set('Archived sessions opened')}
          onSwitchInstance={id => switched.set(id ? `Selected instance: ${id}` : '')}
          instanceOptions={[
            { id: 'fixture', label: 'Current fixture', active: true, disabled: false },
            { id: 'unavailable', label: 'Unavailable fixture', active: false, disabled: true },
            { id: 'remote', label: 'Remote fixture', active: false, disabled: false },
          ]} />
      </View>
      <Text>{restoreAudit()}</Text><Text>{settleAudit()}</Text><Text>{switched()}</Text><Text>{opened()}</Text><Text testID="fixture-open-directory">{targetDirectory()}</Text>
    </View>
  </If>;
}
mount(ProjectsFixture);
