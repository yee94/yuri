import { mount, signal, Text, View } from 'nsh';
import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
import { language } from './i18n';
import { SettingsHome, SettingsPage, type SettingsRoute } from './settings';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
import { captureHostOperation } from './state';

function MagicPromptsTestApp() {
  language.set('en');
  const boot = settingsEngineFixtureBoot();
  const nav = createNavStack<SettingsRoute | { page: 'home' }>([{ page: 'magic-prompts' }]);
  const audit = signal('');
  const callbacks = { onOpen: (next: SettingsRoute) => nav.push(next), onBack: () => nav.pop(), onConnect: () => undefined };
  return <If when={boot.mounted()}><View class="flex-1">
    <Button testID="magic-fixture-search" onPress={() => nav.push({ page: 'home' })}><Text>Open Settings search</Text></Button>
    <Button testID="magic-fixture-audit" onPress={() => {
      const operation = captureHostOperation();
      if (operation.current()) void operation.request('/fixture/magic-prompts/audit').then(value => { if (operation.current()) audit.set(JSON.stringify(value)); });
    }}><Text>Inspect Magic Prompts requests</Text></Button>
    <Text>{audit()}</Text>
    <NavStack state={nav} class="flex-1">{route => route.page === 'home'
      ? <NavPage title="Settings" class="flex-1"><SettingsHome {...callbacks} showTitle={false} active={boot.active() && nav.routes().at(-1) === route} /></NavPage>
      : <SettingsPage {...callbacks} {...route} active={boot.active() && nav.routes().at(-1) === route} />
    }</NavStack>
  </View></If>;
}

mount(MagicPromptsTestApp);
