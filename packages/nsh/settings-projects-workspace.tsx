import { platform, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { SettingsGroup, SettingsRow, SettingsTextInput, settingsAction } from './settings-controls';
import { workspaceDirectoryPath, type listWorkspaceDirectory } from './settings-projects-workspace-core';

type Directory = Awaited<ReturnType<typeof listWorkspaceDirectory>>;

function parentDirectory(path: string) {
  if (path === '/' || /^[a-z]:\/$/i.test(path) || /^\/\/[^/]+\/[^/]+$/.test(path)) return '';
  const parent = path.slice(0, path.lastIndexOf('/'));
  return /^[a-z]:$/i.test(parent) ? `${parent}/` : parent || '/';
}

export function ProjectWorkspaceFields(props: {
  paths: string[];
  disabled: boolean;
  onDirectory: (input?: string, add?: boolean) => Promise<Directory | undefined>;
  onRemove: (path: string) => void;
  onPrimary: (path: string) => void;
}) {
  const input = signal('');
  const listing = signal<Directory | null>(null);
  async function add() {
    if (props.disabled || !input().trim()) return;
    if (await props.onDirectory(input(), true)) input.set('');
  }
  async function browse(path?: string) {
    if (props.disabled) return;
    const directory = await props.onDirectory(path);
    if (!directory) return;
    listing.set({ ...directory, entries: [...directory.entries].sort((left, right) => left.name.localeCompare(right.name)) });
    input.set(directory.path);
  }

  return <SettingsGroup label={t('workspace.paths.sectionTitle')} description={t('workspace.paths.sameMachineHint')}>
    <If when={!props.paths.length}>
      <SettingsRow description={t('workspace.paths.empty')} />
    </If>
    <Each of={props.paths} key={path => path}>{(path, index) =>
      <SettingsRow label={path()} description={index() === 0 ? t('workspace.paths.primaryBadge') : undefined} layout="stacked" separated={index() > 0}>
        <View class="flex-row items-center gap-2">
          <If when={index() > 0}>
            <Button testID={`settings-workspace-primary-${index()}`} class={settingsAction} disabled={props.disabled} onPress={() => props.onPrimary(path())}>
              <Text class="text-foreground">{t('workspace.paths.setPrimary')}</Text>
            </Button>
          </If>
          <Button testID={`settings-workspace-remove-${index()}`} class={platform?.desktop === true ? 'size-7 items-center justify-center rounded-md hover:bg-accent active:bg-accent disabled:opacity-40' : 'min-h-11 min-w-11 items-center justify-center rounded-xl active:bg-accent disabled:opacity-40'} disabled={props.disabled}
            accessibilityLabel={t('workspace.paths.removeAria', { path: path() })} onPress={() => props.onRemove(path())}><Icon name="close" size={platform?.desktop === true ? 15 : 20} /></Button>
        </View>
      </SettingsRow>
    }</Each>
    <SettingsRow layout="stacked" separated>
      <View class="flex-row items-center gap-2">
        <View class="flex-1 min-w-0">
          <SettingsTextInput fullWidth testID="settings-workspace-path" accessibilityLabel={t('directoryExplorerDialog.pathInput.placeholder')}
            placeholder={t('workspace.paths.addPlaceholder')} autoCapitalize="none" autoCorrect={false} disabled={props.disabled}
            value={input()} onChange={value => input.set(value)} />
        </View>
        <Button testID="settings-workspace-add" class={settingsAction} disabled={props.disabled || !workspaceDirectoryPath(input())} onPress={() => { void add(); }}>
          <Text class="text-foreground">{t('workspace.paths.addButton')}</Text>
        </Button>
      </View>
    </SettingsRow>
    <SettingsRow testID="settings-workspace-browse" label={t('directoryExplorerDialog.browse.directories')} description={listing()?.path} separated
      labelDisabled={props.disabled} onLabelPress={() => { void browse(workspaceDirectoryPath(input()) || listing()?.path); }} />
    <If when={!!listing() && !!parentDirectory(listing()!.path)}>
      <SettingsRow label={t('directoryExplorerDialog.browse.parentDirectory')} separated labelDisabled={props.disabled}
        onLabelPress={() => { void browse(parentDirectory(listing()!.path)); }} />
    </If>
    <Each of={listing()?.entries ?? []} key={entry => entry.path}>{entry =>
      <SettingsRow label={entry().name} separated labelDisabled={props.disabled} onLabelPress={() => { void browse(entry().path); }} />
    }</Each>
  </SettingsGroup>;
}
