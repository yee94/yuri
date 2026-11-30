import { mount, Text } from 'nsh';
import { createNavStack, NavStack } from 'nsh/base';
import { language } from './i18n';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
import { SettingsProjectsPage } from './settings-projects';
import { app } from './state';

language.set('en');
function WorkspaceSettingsFixture() {
  const boot = settingsEngineFixtureBoot();
  const nav = createNavStack(['project']);
  return <><Text>{JSON.stringify(app.projects().map(project => [project.id, project.path, project.paths]))}</Text>
    <If when={boot.mounted()}><NavStack state={nav} class="flex-1">{() =>
      <SettingsProjectsPage page="projects" entity="fixture" onOpen={() => {}} onBack={() => {}} onConnect={() => {}} />
    }</NavStack></If></>;
}

mount(WorkspaceSettingsFixture);
