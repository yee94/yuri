import { host, mount, signal, Text, View } from 'nsh';
import { Button, createNavStack, Input, NavPage, NavStack } from 'nsh/base';
import { language } from './i18n';
import { SettingsHome, SettingsPage, type SettingsRoute } from './settings';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
import { WideSettingsPage } from './wide-settings';

language.set('en');

type FixtureRoute = { page: 'home' } | { page: 'wide' } | SettingsRoute;

function SettingsSwarmFixtureApp() {
  const boot = settingsEngineFixtureBoot();
  const nav = createNavStack<FixtureRoute>([{ page: 'home' }]);
  const auditText = signal('');
  const configDraft = signal('');

  const callbacks = {
    onOpen: (route: SettingsRoute) => nav.push(route),
    onBack: () => nav.pop(),
    onConnect: () => undefined,
  };

  return (
    <If when={boot.mounted()}>
      <View class="flex-1">
        <View class="flex-row" style={{ height: 28, gap: 6 }}>
          <Button
            testID="swarm-fixture-open-wide"
            onPress={() => nav.push({ page: 'wide' })}
          >
            <Text>Wide</Text>
          </Button>
          <Button testID="swarm-fixture-mode-fresh" onPress={() => { void host.call('swarm.fixture.mode', { mode: 'fresh' }); }}><Text>Fresh</Text></Button>
          <Button
            testID="swarm-fixture-mode-unavailable"
            onPress={() => {
              void host.call('swarm.fixture.mode', { mode: 'unavailable' });
            }}
          >
            <Text>Unavailable</Text>
          </Button>
          <Button
            testID="swarm-fixture-short-ttl"
            onPress={() => {
              void host.call('swarm.fixture.mode', { mode: 'normal', ticketTtlMs: 1200 });
            }}
          >
            <Text>ShortTTL</Text>
          </Button>
          <Button
            testID="swarm-fixture-long-ttl"
            onPress={() => {
              void host.call('swarm.fixture.mode', { mode: 'normal', ticketTtlMs: 120000 });
            }}
          >
            <Text>LongTTL</Text>
          </Button>
          <Button
            testID="swarm-fixture-audit"
            onPress={() => {
              void host.call('swarm.fixture.calls', {}).then(res => auditText.set(JSON.stringify(res)));
            }}
          >
            <Text>Audit</Text>
          </Button>
          <Input
            testID="swarm-fixture-config"
            value={configDraft()}
            style={{ width: 80, height: 24 }}
            onChange={event => configDraft.set(event.value)}
          />
          <Button
            testID="swarm-fixture-apply"
            onPress={() => {
              try {
                const payload = JSON.parse(configDraft());
                void host.call('swarm.fixture.mode', payload);
              } catch {
                // ignore malformed test payload
              }
            }}
          >
            <Text>Apply</Text>
          </Button>
        </View>
        <Text testID="swarm-fixture-audit-output">{auditText()}</Text>
        <NavStack state={nav} class="flex-1">
          {route => {
            if (route.page === 'home') {
              return (
                <NavPage title="Settings" headerBackTitle="" class="flex-1">
                  <SettingsHome {...callbacks} showTitle={false} active={boot.active() && nav.routes().at(-1) === route} />
                </NavPage>
              );
            }
            if (route.page === 'wide') {
              return (
                <WideSettingsPage
                  initialRoute={{ page: 'swarm' }}
                  active={boot.active() && nav.routes().at(-1) === route}
                  onClose={() => nav.pop()}
                  onConnect={() => undefined}
                />
              );
            }
            return (
              <SettingsPage
                {...callbacks}
                {...route}
                active={boot.active() && nav.routes().at(-1) === route}
              />
            );
          }}
        </NavStack>
      </View>
    </If>
  );
}

mount(SettingsSwarmFixtureApp);
