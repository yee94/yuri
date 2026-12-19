import { mount, signal, Text, View } from 'nsh';
import { createNavStack, NavPage, NavStack } from 'nsh/base';
import { language } from './i18n';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
import { WideSettingsPage } from './wide-settings';

language.set('en');

function WideSettingsFixtureApp() {
  const boot = settingsEngineFixtureBoot();
  const closed = signal(false);
  const nav = createNavStack<Array<'wide' | 'closed'>[number]>(['wide']);
  return (
    <If when={boot.mounted()}>
      <View class="flex-1">
        <If when={closed()}>
          <View testID="wide-settings-closed" class="flex-1 items-center justify-center">
            <Text>Wide settings closed</Text>
          </View>
        </If>
        <If when={!closed()}>
          <NavStack state={nav} class="flex-1">
            {route =>
              route === 'wide' ? (
                <WideSettingsPage
                  initialRoute={{ page: 'general', directory: '/fixture/project' }}
                  active={boot.active()}
                  onClose={() => closed.set(true)}
                  onConnect={() => undefined}
                />
              ) : (
                <NavPage title="Closed" class="flex-1" />
              )
            }
          </NavStack>
        </If>
      </View>
    </If>
  );
}

mount(WideSettingsFixtureApp);
