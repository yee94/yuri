import { mount, signal, Text, View } from 'nsh';
import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
import { TaskEditor } from './features';
import { app } from './state';
import { language } from './i18n';

function TaskEditorFixture() {
  language.set('en');
  app.connection.set({ id: 'task-fixture', label: 'Fixture', url: 'https://host.example', lastUsedAt: 0 });
  app.runtimeScope.set({ hostID: 'task-fixture', lease: 'task-fixture-lease' });
  app.projects.set([{ id: 'wrong-first', name: 'Wrong first', path: '/first' }, { id: 'actual', name: 'Actual project', path: '/actual' }, { id: 'other', name: 'Other project', path: '/other' }]);
  const nav = createNavStack<{ kind: 'root' | 'task' }>([{ kind: 'root' }]), saved = signal(false);
  return <NavStack state={nav} class="flex-1">{route => route.kind === 'task'
    ? <TaskEditor active={nav.routes().at(-1) === route} creationContext={{ projectID: 'actual', directory: '/actual/worktree', selection: { providerID: 'actual-provider', modelID: 'actual-model', variant: 'high', agent: 'plan' }, commandContext: { sessionID: null, hasMessages: false, hasNewDraft: false } }} onDone={() => { saved.set(true); nav.pop(); }} />
    : <NavPage title="Task fixture" headerBackTitle=""><View><Button testID="task-fixture-open" onPress={() => nav.push({ kind: 'task' })}><Text>Open Task</Text></Button><If when={saved()}><Text testID="task-fixture-finished">Finished</Text></If></View></NavPage>}
  </NavStack>;
}
mount(TaskEditorFixture);
