import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { SettingsGit } from './settings-git';
import { language } from './i18n';
import { native } from './runtime';
import { admitSettingsFixture } from './settings-raw-fixture-bootstrap';

language.set('en');
function GitIdentityFixture() {
  const ready = signal(false), audit = signal(''), navigation = signal(0);
  void admitSettingsFixture().then(() => ready.set(true)).catch(() => audit.set('Fixture scope admission failed'));
  return <View class="flex-1 flex-col bg-background">
    <If when={ready()}><SettingsGit page="git" active onOpen={() => navigation.set(navigation() + 1)} onBack={() => navigation.set(navigation() + 1)} onConnect={() => undefined} /></If>
    <Text>{`Navigation ${navigation()}`}</Text>
    <Button testID="git-identity-audit" onPress={() => { void native('git.identity.fixture.audit').then(value => audit.set(JSON.stringify(value))); }}><Text>Audit fixture</Text></Button>
    <Text>{audit()}</Text>
  </View>;
}
mount(GitIdentityFixture);
