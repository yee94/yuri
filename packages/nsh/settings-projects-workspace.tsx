import { platform, signal, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { SettingsActionButton, SettingsGroup, SettingsRow, SettingsTextInput } from './settings-controls';
import { workspaceDirectoryPath, type listWorkspaceDirectory } from './settings-projects-workspace-core';

type Directory = Awaited<ReturnType<typeof listWorkspaceDirectory>>;
function parentDirectory(path: string) {
  if (path === '/' || /^[a-z]:\/$/i.test(path) || /^\/\/[^/]+\/[^/]+$/.test(path)) return '';
  const parent = path.slice(0, path.lastIndexOf('/'));
  return /^[a-z]:$/i.test(parent) ? `${parent}/` : parent || '/';
}

export function ProjectWorkspaceFields(props: { paths: string[]; disabled: boolean; onDirectory: (input?: string, add?: boolean) => Promise<Directory | undefined>; onRemove: (path: string) => void; onPrimary: (path: string) => void }) {
  const input = signal(''), listing = signal<Directory | null>(null);
  async function add() { if (!props.disabled && input().trim() && await props.onDirectory(input(), true)) input.set(''); }
  async function browse(path?: string) {
    if (props.disabled) return;
    const dir = await props.onDirectory(path);
    if (!dir) return;
    listing.set({ ...dir, entries: [...dir.entries].sort((a, b) => a.name.localeCompare(b.name)) });
    input.set(dir.path);
  }

  return <SettingsGroup label={t('workspace.paths.sectionTitle')} description={t('workspace.paths.sameMachineHint')}>
    <If when={!props.paths.length}><SettingsRow description={t('workspace.paths.empty')} /></If>
    <Each of={props.paths} key={p => p}>{(path, i) => <SettingsRow label={path()} description={i() === 0 ? t('workspace.paths.primaryBadge') : undefined} layout="stacked" separated={i() > 0}>
      <View class="flex-row items-center gap-2">
        <If when={i() > 0}><SettingsActionButton testID={`settings-workspace-primary-${i()}`} disabled={props.disabled} label={t('workspace.paths.setPrimary')} onPress={() => props.onPrimary(path())} /></If>
        <Button testID={`settings-workspace-remove-${i()}`} class={platform?.desktop === true ? 'size-7 items-center justify-center rounded-md hover:bg-accent active:bg-accent disabled:opacity-40' : 'min-h-11 min-w-11 items-center justify-center rounded-xl active:bg-accent disabled:opacity-40'} disabled={props.disabled} accessibilityLabel={t('workspace.paths.removeAria', { path: path() })} onPress={() => props.onRemove(path())}><Icon name="close" size={platform?.desktop === true ? 15 : 20} /></Button>
      </View>
    </SettingsRow>}</Each>
    <SettingsRow layout="stacked" separated>
      <View class="flex-row items-center gap-2">
        <View class="flex-1 min-w-0"><SettingsTextInput fullWidth testID="settings-workspace-path" accessibilityLabel={t('directoryExplorerDialog.pathInput.placeholder')} placeholder={t('workspace.paths.addPlaceholder')} autoCapitalize="none" autoCorrect={false} disabled={props.disabled} value={input()} onChange={v => input.set(v)} /></View>
        <SettingsActionButton testID="settings-workspace-add" disabled={props.disabled || !workspaceDirectoryPath(input())} label={t('workspace.paths.addButton')} onPress={() => { void add(); }} />
      </View>
    </SettingsRow>
    <SettingsRow testID="settings-workspace-browse" label={t('directoryExplorerDialog.browse.directories')} description={listing()?.path} separated labelDisabled={props.disabled} onLabelPress={() => { void browse(workspaceDirectoryPath(input()) || listing()?.path); }} />
    <If when={!!listing() && !!parentDirectory(listing()!.path)}><SettingsRow label={t('directoryExplorerDialog.browse.parentDirectory')} separated labelDisabled={props.disabled} onLabelPress={() => { void browse(parentDirectory(listing()!.path)); }} /></If>
    <Each of={listing()?.entries ?? []} key={e => e.path}>{e => <SettingsRow label={e().name} separated labelDisabled={props.disabled} onLabelPress={() => { void browse(e().path); }} />}</Each>
  </SettingsGroup>;
}
