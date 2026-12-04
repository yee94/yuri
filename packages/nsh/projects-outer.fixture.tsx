import { mount, signal, Text, View } from 'nsh';
import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
import { ProjectDirectoryPage } from './projects-directory';
import { ProjectsHomeSheet, type ProjectHomeSheetIntent } from './projects-home-sheet';
import { ProjectsSearchPage } from './projects-search';
import { language } from './i18n';
import { projectsFixtureAdmission } from './tests/projects-fixture-admission';

function ProjectsOuterFixture() {
  language.set('en');
  const admission = projectsFixtureAdmission();
  const nav = createNavStack<{ kind: 'root' | 'directory' | 'search' | 'result'; value?: string }>([{ kind: 'root' }]);
  const sheet = signal<ProjectHomeSheetIntent | null>(null);
  return <If when={admission.ready()} else={<Text>{admission.error() || 'Loading Projects fixture connection'}</Text>}><NavStack state={nav} class="flex-1">{route => {
    if (route.kind === 'directory') return <ProjectDirectoryPage onAdded={(project, options) => { if (options.openDraft) { nav.pop(); nav.push({ kind: 'result', value: `Draft: ${project.path}` }); } }} />;
    if (route.kind === 'search') return <ProjectsSearchPage focusDirectory="/workspace/focus" onBack={() => nav.pop()} commands={[{ id: 'settings', title: 'Fixture settings action', group: 'commands', onSelect: () => nav.push({ kind: 'result', value: 'Settings action reached' }) }]} onOpenChat={(target, options) => nav.push({ kind: 'result', value: `${target.id}:${options?.messageID ?? 'title'}` })} onOpenFile={(directory, path) => nav.push({ kind: 'result', value: `${directory}:${path}` })} />;
    if (route.kind === 'result') return <NavPage title="Result" headerBackTitle=""><Text>{route.value}</Text></NavPage>;
    return <NavPage title="Projects fixture" headerBackTitle=""><View>
      <Button testID="fixture-directory" onPress={() => nav.push({ kind: 'directory' })}><Text>Directory fixture</Text></Button>
      <Button testID="fixture-workspace-sheet" onPress={() => sheet.set({ kind: 'directory' })}><Text>Workspace sheet fixture</Text></Button>
      <Button testID="fixture-search" onPress={() => nav.push({ kind: 'search' })}><Text>Search fixture</Text></Button>
      <If when={!!sheet()}><ProjectsHomeSheet intent={sheet()!} onReplace={sheet.set} onClosed={() => sheet.set(null)}
        navigation={{ onOpenChat: () => {}, onOpenProject: () => {}, onOpenFiles: () => {}, onOpenChanges: () => {}, onAddProject: () => {}, onEditProject: () => {},
          onNewSession: project => { if (project) nav.push({ kind: 'result', value: `Draft: ${project.name} | ${project.path} | ${project.paths?.length ?? 'legacy'}` }); } }} />
      </If>
    </View></NavPage>;
  }}</NavStack></If>;
}
mount(ProjectsOuterFixture);
