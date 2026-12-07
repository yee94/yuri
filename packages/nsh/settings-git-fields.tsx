import { colorScheme, Keyboard, platform, token, View } from 'nsh';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { nativeAppearance } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow } from './settings-controls';

const colors = ['keyword', 'error', 'string', 'function', 'type'] as const;
const icons = [
  { key: 'branch', icon: 'git-branch' },
  { key: 'briefcase', icon: 'briefcase' },
  { key: 'house', icon: 'home' },
  { key: 'graduation', icon: 'graduation-cap' },
  { key: 'code', icon: 'code' },
] as const;
const paletteButton = () => platform?.desktop === true
  ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40'
  : 'size-9 rounded-lg items-center justify-center active:bg-accent disabled:opacity-40';

export function gitIdentityColor(value: string) {
  const mode = colorScheme();
  const { colors } = nativeAppearance.current()?.webTheme?.[mode] ?? getDefaultTheme(mode === 'dark');
  if (value === 'error') return colors.status.error;
  return value === 'keyword' || value === 'string' || value === 'function' || value === 'type' ? colors.syntax.base[value] : undefined;
}
const inputLabels = {
  name: 'profileName',
  userName: 'userName',
  userEmail: 'emailAddress',
  sshKey: 'sshKeyPath',
  signingKey: 'signingKey',
  host: 'host',
} as const;
const contactFields = ['userName', 'userEmail'] as const;

type IdentityFieldsProps = {
  draft: Row;
  disabled: boolean;
  importing?: boolean;
  onChange: (key: keyof typeof inputLabels | 'color' | 'icon' | 'authType', next: string) => void;
  onSignCommits: (next: boolean) => void;
};

function IdentityInput(props: Omit<IdentityFieldsProps, 'onSignCommits'> & { field: keyof typeof inputLabels; separated?: boolean; inactive?: boolean }) {
  const label = `settings.gitIdentities.editor.field.${inputLabels[props.field]}` as const;
  const fieldID = props.importing && props.field === 'userName' ? 'user'
    : props.importing && props.field === 'userEmail' ? 'email' : props.field;
  return <SettingsRow label={t(label)} separated={props.separated}>
    <SettingsTextInput testID={`${props.importing ? 'git-credential' : 'settings-git'}-${fieldID}`}
      accessibilityLabel={t(label)} value={text(props.draft[props.field])}
      autoCapitalize="none" autoCorrect={false} disabled={props.disabled || props.inactive}
      onChange={value => props.onChange(props.field, value)} />
  </SettingsRow>;
}

export function GitIdentityFields(props: IdentityFieldsProps) {
  const tokenAuth = () => props.draft.authType === 'token';
  const color = () => text(props.draft.color) || (props.importing ? 'string' : 'keyword');
  const icon = () => text(props.draft.icon) || (props.importing ? 'code' : 'branch');
  const choose = (field: 'color' | 'icon', value: string) => {
    Keyboard.dismiss();
    props.onChange(field, value);
  };
  return <>
    <SettingsGroup>
      <IdentityInput field="name" draft={props.draft} importing={props.importing} disabled={props.disabled} onChange={props.onChange} />
      <If when={props.importing} else={<>
        <SettingsRow label={t('settings.gitIdentities.editor.field.color')} separated layout="stacked">
          <View class="flex-row flex-wrap gap-1">
            <Each of={colors}>{value => <View testID={`settings-git-color-${value()}`} class={paletteButton()} role="button" accessible
              accessibilityLabel={t(`settings.github.native.color.${value()}`)} accessibilityState={{ selected: color() === value() }}
              disabled={props.disabled} onPress={() => choose('color', value())}>
              <View style={{
                width: 24, height: 24, borderRadius: 6, backgroundColor: gitIdentityColor(value()),
                borderWidth: 2, borderColor: color() === value() ? token('foreground') : 'transparent',
              }} />
            </View>}</Each>
          </View>
        </SettingsRow>
        <SettingsRow label={t('settings.gitIdentities.editor.field.icon')} separated layout="stacked">
          <View class="flex-row flex-wrap gap-1">
            <Each of={icons}>{item => <View testID={`settings-git-icon-${item().key}`} class={paletteButton()} role="button" accessible
              accessibilityLabel={t(`settings.github.native.icon.${item().key}`)} accessibilityState={{ selected: icon() === item().key }}
              style={icon() === item().key ? { backgroundColor: token('accent') } : undefined}
              disabled={props.disabled} onPress={() => choose('icon', item().key)}>
              <Icon name={item().icon} size={16} color={icon() === item().key ? gitIdentityColor(color()) : token('muted-foreground')} />
            </View>}</Each>
          </View>
        </SettingsRow>
      </>}>
        <SettingsRow label={t('settings.gitIdentities.editor.field.color')} separated>
          <SettingsSelect label={t('settings.gitIdentities.editor.field.color')} value={color()} disabled={props.disabled}
            items={colors.map(value => ({ value, title: t(`settings.github.native.color.${value}`) }))} onChange={next => props.onChange('color', next)} />
        </SettingsRow>
        <SettingsRow label={t('settings.gitIdentities.editor.field.icon')} separated>
          <SettingsSelect label={t('settings.gitIdentities.editor.field.icon')} value={icon()} disabled={props.disabled}
            items={icons.map(({ key }) => ({ value: key, title: t(`settings.github.native.icon.${key}`) }))} onChange={next => props.onChange('icon', next)} />
        </SettingsRow>
      </If>
    </SettingsGroup>
    <SettingsGroup>
      <Each of={contactFields}>{(field, index) => <IdentityInput field={field()} separated={index() > 0} draft={props.draft}
        importing={props.importing} disabled={props.disabled} onChange={props.onChange} />}</Each>
    </SettingsGroup>
    <SettingsField label={t('settings.gitIdentities.editor.field.authMethod')}>
      <SettingsSelect testID={props.importing ? undefined : 'settings-git-auth'} label={t('settings.gitIdentities.editor.field.authMethod')}
        value={tokenAuth() ? 'token' : 'ssh'} disabled={props.disabled}
        items={[{ value: 'ssh', title: 'SSH' }, { value: 'token', title: t('settings.gitIdentities.editor.field.authToken') }]} onChange={next => props.onChange('authType', next)} />
    </SettingsField>
    <SettingsGroup>
      <If when={tokenAuth()}>
        <IdentityInput field="host" draft={props.draft} importing={props.importing} disabled={props.disabled} onChange={props.onChange} />
      </If>
      <If when={!tokenAuth()}>
        <IdentityInput field="sshKey" draft={props.draft} importing={props.importing} disabled={props.disabled} onChange={props.onChange} />
      </If>
      <SettingsToggleRow label={t('settings.gitIdentities.editor.field.signCommits')} description={t('settings.gitIdentities.editor.section.commitSigning')}
        checked={props.draft.signCommits === true} disabled={props.disabled} onChange={props.onSignCommits} separated />
      <IdentityInput field="signingKey" draft={props.draft} importing={props.importing} disabled={props.disabled}
        inactive={props.draft.signCommits !== true} onChange={props.onChange} separated />
    </SettingsGroup>
  </>;
}
