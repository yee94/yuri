import { cleanup, Clipboard, effect, signal, Text, untracked, View, type JSX } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { t } from './i18n';
import { nativeCodeTextViewStyles } from './appearance';
import { text, type Row } from './model';
import { SettingsActionHeader, SettingsFeedback, SettingsGroup, SettingsRow, settingsAction, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { findRuntimeMatches, nativePluginRewrite, nativePluginTarget, readNativePluginInventory, readNativePluginRegistry, reloadNativePlugins, resolveEffectivePluginVersion, resolveLoadState, resolveUpdateFlag, updateNativePlugin, type PluginRuntimeInfo } from './settings-plugin-runtime-core';

export function SettingsPluginRuntime(props: { item: Row; directory?: string; disabled: boolean; headerActions: (reload: JSX.Element) => JSX.Element; onUpdated: (spec?: string) => void; onBusy: (value: boolean) => void }) {
  const state = settingsPageLifetime(), registryState = settingsPageLifetime();

  const directory = props.directory;
  const current = () => state.current() && props.directory === directory;
  const inventory = signal<PluginRuntimeInfo[] | null>(null), registry = signal<Row | null>(null), expanded = signal(false);
  effect(() => { const busy = state.busy() || registryState.busy(); untracked(() => props.onBusy(busy)); });
  cleanup(() => props.onBusy(false));
  const target = () => nativePluginTarget(props.item);
  const currentRegistry = () => { const selected = target(); return selected?.kind === 'package' && registry()?.spec === selected.target ? registry() : null; };
  const matches = () => { const selected = target(); return selected && inventory() ? findRuntimeMatches(selected, inventory()!) : []; };
  const load = () => resolveLoadState(matches());
  const failure = () => { const value = load(); return value.kind === 'failed' ? value : null; };
  const update = () => resolveUpdateFlag(matches());
  const available = () => target()?.kind === 'package' && (update() !== 'none' || !!nativePluginRewrite(currentRegistry()));
  async function snapshot(check = false, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (!(operation.current() && current())) return;
    const next = await readNativePluginInventory(operation.request, directory, check);
    if ((operation.current() && current())) { inventory.set(next); state.ready.set(true); }
  }
  async function readRegistry(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    const selected = target();
    if (selected?.kind !== 'package' || !(operation.current() && current())) return;
    await registryState.perform(async (operation) => { const next = await readNativePluginRegistry(operation.request, selected.target, directory); if ((operation.current() && current()) && registryState.current()) registry.set(next); });
  }
  void state.perform((operation) => snapshot(undefined, operation));
  void readRegistry();
  state.observeOperation(operation => { if (operation) { void state.perform(lane => snapshot(false, lane), operation); void readRegistry(operation); } });
  registryState.observeOperation(operation => { if (operation) void readRegistry(); });
  async function reload() {
    if (props.disabled || !current()) return;
    await state.perform(async operation => {
      await reloadNativePlugins(operation.request, operation.current);
      if (!operation.current()) return;
      state.notice.set(t('settings.plugins.page.toast.reloaded'));
      await snapshot(undefined, operation);
    });
  }
  async function updatePackage() {
    if (props.disabled || !current()) return;
    await state.perform(async operation => {
      const selected = target();
      if (!selected || !available()) return;
      const rewrite = nativePluginRewrite(currentRegistry());
      const result = await updateNativePlugin(operation.request, selected, text(props.item.id), currentRegistry(), directory, operation.current);
      if (!(operation.current() && current())) return;
      props.onUpdated(rewrite || undefined);
      if (rewrite) registry.set(null);
      if (result.warning) state.error.set(result.warning);
      else state.notice.set(t('settings.plugins.update.toast.done', { name: text(props.item.spec) }));
      await snapshot(undefined, operation);
      await readRegistry(operation);
    });
  }
  async function copyFailure() {
    const operation = state.operation(), error = failure()?.error;
    if (!operation?.current() || !error) return;
    try {
      await Clipboard.writeText(error);
      if (operation.current()) state.notice.set(t('settings.plugins.status.failed.copied'));
    } catch {
      if (operation.current()) state.error.set(t('settings.plugins.status.failed.copyFailed'));
    }
  }
  const status = () => {
    if (!inventory() || !target()) return t('settings.plugins.status.unknown.description');
    if (load().kind === 'failed') return t('settings.plugins.status.failed.title');
    if (load().kind === 'notReported') return t('settings.plugins.status.notReported.description');
    const version = resolveEffectivePluginVersion(matches());
    return version ? t('settings.plugins.status.loadedVersion', { version }) : t('settings.plugins.status.loaded');
  };
  const errorLines = () => (failure()?.error || '').split('\n');
  return <>
    <SettingsActionHeader actions={props.headerActions(<Button testID="plugin-reload" class={settingsAction} disabled={!current() || props.disabled || state.busy()} onPress={() => { void reload(); }}>
      <Text class="text-foreground">{t('settings.plugins.page.action.reload')}</Text>
    </Button>)} />
    <SettingsFeedback state={state} retry={() => { void state.perform((operation) => snapshot(undefined, operation)); }} />
    <SettingsFeedback state={registryState} retry={() => { void readRegistry(); }} />
    <SettingsGroup label={t('settings.plugins.page.header.entry')}>
      <SettingsRow label={status()} />
      <If when={!!failure()}>
        <SettingsRow layout="stacked" separated>
          <TextView document={{ blocks: [{ type: 'codeBlock', code: (expanded() ? errorLines() : errorLines().slice(0, 2)).join('\n') }] }} selectable styles={nativeCodeTextViewStyles()} class="text-sm text-foreground" />
          <If when={!!failure()?.ref}><Text class="text-muted-foreground">{t('settings.plugins.status.failed.ref', { ref: failure()?.ref || '' })}</Text></If>
          <If when={errorLines().length > 2}>
            <Button class={settingsAction} onPress={() => expanded.set(!expanded())}>
              <Text class="text-foreground">{expanded() ? t('settings.plugins.status.failed.collapse') : t('settings.plugins.status.failed.expand', { count: errorLines().length })}</Text>
            </Button>
          </If>
          <Button testID="plugin-copy-error" class={settingsAction} onPress={() => { void copyFailure(); }}><Text class="text-foreground">{t('settings.plugins.status.failed.copy')}</Text></Button>
        </SettingsRow>
      </If>
      <SettingsRow separated><View class="flex-row flex-wrap justify-end gap-2">
        <Button testID="plugin-runtime-refresh" class={settingsAction} disabled={state.busy()} onPress={() => { void state.perform(operation => snapshot(undefined, operation)); }}><Text class="text-foreground">{t('sidebarFilesTree.actions.refreshTitle')}</Text></Button>
        <If when={target()?.kind === 'package'}><Button testID="plugin-check-updates" class={settingsAction} disabled={props.disabled || state.busy() || registryState.busy()} onPress={() => { if (props.disabled || !current()) return; void state.perform(async operation => { await snapshot(true, operation); await readRegistry(operation); }); }}><Text class="text-foreground">{t('settings.plugins.sidebar.actions.refresh')}</Text></Button></If>
      </View></SettingsRow>
      <If when={available()}>
        <SettingsRow separated label={update() === 'updating' ? t('settings.plugins.update.running') : text(currentRegistry()?.latestVersion) ? t('settings.plugins.update.available.toVersion', { version: text(currentRegistry()?.latestVersion) }) : t('settings.plugins.update.available.title')}>
          <Button testID="plugin-update" class={settingsAction} disabled={props.disabled || state.busy() || registryState.busy() || update() === 'updating'} onPress={() => { void updatePackage(); }}><Text class="text-foreground">{t('settings.plugins.update.action')}</Text></Button>
        </SettingsRow>
      </If>
    </SettingsGroup>
  </>;
}
