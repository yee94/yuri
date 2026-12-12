import { mount } from 'nsh';
import { DesktopSetupTour } from './desktop-setup-tour';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
import { language } from './i18n';

function ProviderTourFixture() {
  language.set('en');
  const boot = settingsEngineFixtureBoot();
  return <If when={boot.mounted()}><DesktopSetupTour initialStep={1} /></If>;
}
mount(ProviderTourFixture);
