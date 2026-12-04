import { mount, Scroll, signal, Text } from 'nsh';
import { Button } from 'nsh/base';
import { language, t } from './i18n';
import { SettingsActionHeader, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsAction, settingsPageContent } from './settings-controls';

function SettingsDesignFixture() {
  const checked = signal(false), changes = signal(0), prompt = signal(''), preset = signal('concise'), model = signal('');
  return <Scroll class="flex-1" contentStyle={settingsPageContent()}>
    <SettingsActionHeader testID="fixture-actions" actions={
      <Button class={settingsAction} disabled={!prompt()}><Text class="text-foreground">{t('settings.plugins.page.action.save')}</Text></Button>
    } />
    <SettingsGroup testID="fixture-style" label={t('settings.behavior.page.title')} description={t('settings.behavior.page.responseStyle.tooltip')}>
      <SettingsRow testID="fixture-setting-row" label={t('settings.behavior.page.responseStyle.preset')}>
        <SettingsSelect testID="fixture-preset" label={t('settings.behavior.page.responseStyle.preset')} value={preset()} onChange={value => preset.set(value)}
          items={[
            { value: 'concise', title: t('settings.behavior.page.responseStyle.option.concise') },
            { value: 'detailed', title: t('settings.behavior.page.responseStyle.option.detailed') },
          ]} />
      </SettingsRow>
      <SettingsToggleRow separated testID="fixture-style-toggle" label={t('settings.behavior.page.responseStyle.enableAria')} checked={checked()} onChange={value => {
        checked.set(value);
        changes.set(changes() + 1);
      }} />
      <SettingsToggleRow separated testID="fixture-disabled-toggle" label={t('settings.behavior.page.section.systemPrompt')} checked disabled onChange={() => changes.set(changes() + 1)} />
      <SettingsRow separated testID="fixture-model-row" label={t('settings.voice.page.field.model')}>
        <SettingsTextInput testID="fixture-model" accessibilityLabel={t('settings.voice.page.field.model')} value={model()} onChange={value => model.set(value)} />
      </SettingsRow>
    </SettingsGroup>
    <SettingsField testID="fixture-editor-row" layout="stacked" label={t('settings.behavior.page.section.systemPrompt')}>
      <SettingsTextInput testID="fixture-editor" multiline accessibilityLabel={t('settings.behavior.page.section.systemPrompt')} value={prompt()} onChange={value => prompt.set(value)} />
    </SettingsField>
    <SettingsField testID="fixture-value-row" label={t('settings.usage.page.options.showInHeader')}>
      <SettingsValue numeric>{changes()}</SettingsValue>
    </SettingsField>
  </Scroll>;
}

language.set('en');
mount(SettingsDesignFixture);
