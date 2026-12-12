import { cleanup, Clipboard, effect, platform, Text, untracked, View, type JSX } from 'nsh';
import { token } from './appearance-colors';
import { TextView } from 'nsh/base';
import { t } from './i18n';
import { nativeCodeTextViewStyles, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { text, type Row } from './model';
import { createStore, SettingsActionButton, SettingsFeedback, SettingsGroup, SettingsHeaderIconButton, SettingsPageActions, SettingsPluginIcon, SettingsRow, SettingsSpinner, settingsPageLifetime, settingsPalette, settingsType, type SettingsHeaderRegistration, type SettingsOperation } from './settings-controls';
import { PLUGIN_WARNING_KEYS, pluginItemInfo, readNativePluginInventory, readNativePluginRegistry, reloadNativePlugins, updateNativePlugin, type PluginRuntimeInfo } from './settings-plugin-runtime-core';
import { notifyGuiPluginsChanged } from './gui-live-refresh';

export function SettingsPluginRuntime(props: { item: Row; directory?: string; active?: boolean; disabled: boolean; registerHeader?: SettingsHeaderRegistration; headerActions: (reload: JSX.Element) => JSX.Element; onUpdated: (spec?: string) => void; onBusy: (value: boolean) => void }) {
  const isDesktop = () => platform?.desktop === true;
  const state = settingsPageLifetime(), registryState = settingsPageLifetime(), directory = props.directory;
  const current = () => state.current() && props.directory === directory;
  const [s, setS] = createStore({ inventory: null as PluginRuntimeInfo[] | null, registry: null as Row | null, expanded: false, reloading: false, checking: false, updating: false });
  effect(() => { const busy = state.busy() || registryState.busy(); untracked(() => props.onBusy(busy)); });
  cleanup(() => props.onBusy(false));

  const currentRegistry = () => { const base = pluginItemInfo(props.item, null, null); return base.target?.kind === 'package' && s.registry()?.spec === base.target.target ? s.registry() : null; };
  const info = () => pluginItemInfo(props.item, s.inventory(), currentRegistry());
  const failure = () => { const l = info().load; return l.kind === 'failed' ? l : null; };
  const available = () => info().isPackage && (info().update !== 'none' || !!info().rewrite);
  const errorLines = () => (failure()?.error || '').split('\n');
  const isUpdatingNow = () => s.updating() || info().update === 'updating', latestVersion = () => text(currentRegistry()?.latestVersion);

  async function snapshot(check = false, op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || !current()) return;
    const next = await readNativePluginInventory(op.request, directory, check);
    if (op.current() && current()) { setS('inventory', next); state.ready.set(true); }
  }
  async function readRegistry(op: SettingsOperation | null = state.operation(), refresh = false) {
    const selected = info().target;
    if (op?.current() && selected?.kind === 'package' && current()) await registryState.perform(async lane => { const next = await readNativePluginRegistry(lane.request, selected.target, directory, refresh); if (lane.current() && current() && registryState.current()) setS('registry', next); });
  }
  void state.perform(op => snapshot(false, op)); void readRegistry();
  state.observeOperation(op => { if (op) { void state.perform(lane => snapshot(false, lane), op); void readRegistry(op); } });
  registryState.observeOperation(op => { if (op) void readRegistry(); });

  const runFlag = async (flag: 'reloading' | 'checking' | 'updating', work: (op: SettingsOperation) => Promise<void>) => { if (props.disabled || !current()) return; setS(flag, true); try { await state.perform(work); } finally { setS(flag, false); } };
  const reload = () => runFlag('reloading', async op => { await reloadNativePlugins(op.request, op.current); if (op.current()) { notifyGuiPluginsChanged(op.scope); state.notice.set(t('settings.plugins.page.toast.reloaded')); await snapshot(false, op); } });
  const checkUpdates = () => info().isPackage ? runFlag('checking', async op => { await snapshot(true, op); await readRegistry(op, true); }) : Promise.resolve();
  const updatePackage = () => runFlag('updating', async op => {
    const meta = info(); if (!meta.target || !available()) return;
    const result = await updateNativePlugin(op.request, meta.target, text(props.item.id), currentRegistry(), directory, op.current);
    if (!(op.current() && current())) return;
    notifyGuiPluginsChanged(op.scope);
    props.onUpdated(meta.rewrite || undefined);
    if (meta.rewrite) setS('registry', null);
    if (result.warning) state.error.set(result.warning); else state.notice.set(t('settings.plugins.update.toast.done', { name: text(props.item.spec) }));
    await snapshot(false, op); await readRegistry(op);
  });
  const copyFailure = async () => { const op = state.operation(), err = failure()?.error; if (op?.current() && err) try { await Clipboard.writeText(err); if (op.current()) state.notice.set(t('settings.plugins.status.failed.copied')); } catch { if (op.current()) state.error.set(t('settings.plugins.status.failed.copyFailed')); } };

  const statusKind = (): 'loading' | 'unknown' | 'active' | 'failed' | 'notReported' => !s.inventory() ? (state.ready() ? 'unknown' : 'loading') : !info().target ? 'unknown' : info().load.kind;
  const statusText = () => { const k = statusKind(); return k === 'active' ? (info().version ? t('settings.plugins.status.loadedVersion', { version: info().version! }) : t('settings.plugins.status.loaded')) : t(k === 'loading' ? 'common.loading' : k === 'failed' ? 'settings.plugins.status.failed.title' : k === 'notReported' ? 'settings.plugins.status.notReported.title' : 'settings.plugins.status.unknown.title'); };
  const badge = () => { const p = settingsPalette(), k = statusKind(); return k === 'active' ? { bg: p.onlineBg, fg: p.onlineText, dot: p.onlineDot } : k === 'failed' ? { bg: 'rgba(255, 59, 48, 0.14)', fg: p.badgeDot, dot: p.badgeDot } : k === 'notReported' ? { bg: p.offlineBg, fg: p.offlineText, dot: p.offlineDot } : { bg: p.inset, fg: p.secondaryLabel, dot: p.value }; };

  return <>
    <SettingsPageActions register={props.registerHeader}>{props.headerActions(
      <SettingsHeaderIconButton testID="plugin-reload" placement={props.registerHeader ? 'group' : 'sheet'} accessibilityLabel={t('settings.plugins.page.action.reload')} disabled={!current() || props.disabled || state.busy()} onPress={() => { void reload(); }}>
        <If when={s.reloading()} else={<Icon name="refresh" size={isDesktop() ? 15 : 18} />}><SettingsSpinner active={props.active} size={isDesktop() ? 15 : 18} /></If>
      </SettingsHeaderIconButton>
    )}</SettingsPageActions>
    <SettingsFeedback state={state} /><SettingsFeedback state={registryState} />
    <SettingsGroup label={t(info().isFile ? 'settings.plugins.page.header.file' : 'settings.plugins.page.header.entry')}>
      <SettingsRow layout="stacked"><View class="flex-row items-center min-w-0" style={nativeDensity().settings.rowColumns}>
        <SettingsPluginIcon icon={info().icon} imageSource={info().imageSource} size={isDesktop() ? 28 : 36} />
        <View class="flex-1 min-w-0" style={{ gap: nativeDensity().settings.rowCopy.gap }}>
          <Text class="font-semibold" style={{ ...settingsType('label'), fontWeight: '600', color: settingsPalette().label, numberOfLines: 1 }}>{info().spec.name}</Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <View class="flex-row items-center gap-1.5 rounded-full" style={{ paddingHorizontal: 8, paddingVertical: 2, backgroundColor: badge().bg }}>
              <If when={statusKind() === 'loading'} else={<View accessible={false} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: badge().dot }} />}><SettingsSpinner active={props.active} size={10} color={badge().fg} /></If>
              <Text style={{ ...settingsType('helper'), fontWeight: '500', color: badge().fg }}>{statusText()}</Text>
            </View>
            <Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t(info().scopeKey)}</Text>
          </View>
        </View>
        <If when={info().isPackage}><SettingsActionButton testID="plugin-check-updates" compact label={t('settings.plugins.sidebar.actions.refresh')} spinning={s.checking()} active={props.active} disabled={props.disabled || state.busy() || registryState.busy()} onPress={() => { void checkUpdates(); }} /></If>
      </View></SettingsRow>
      <If when={statusKind() === 'notReported' || statusKind() === 'unknown'}><SettingsRow separated description={t(statusKind() === 'notReported' ? 'settings.plugins.status.notReported.description' : 'settings.plugins.status.unknown.description')} /></If>
      <If when={!!failure()}><SettingsRow layout="stacked" separated>
        <TextView document={{ blocks: [{ type: 'codeBlock', code: (s.expanded() ? errorLines() : errorLines().slice(0, 2)).join('\n') }] }} selectable styles={nativeCodeTextViewStyles()} class="text-sm text-foreground" />
        <If when={!!failure()?.ref}><Text style={{ ...settingsType('helper'), color: settingsPalette().secondaryLabel }}>{t('settings.plugins.status.failed.ref', { ref: failure()?.ref || '' })}</Text></If>
        <View class="flex-row flex-wrap items-center justify-end gap-2">
          <If when={errorLines().length > 2}><SettingsActionButton compact label={s.expanded() ? t('settings.plugins.status.failed.collapse') : t('settings.plugins.status.failed.expand', { count: errorLines().length })} onPress={() => setS('expanded', !s.expanded())} /></If>
          <SettingsActionButton testID="plugin-copy-error" compact label={t('settings.plugins.status.failed.copy')} onPress={() => { void copyFailure(); }} />
        </View>
      </SettingsRow></If>
      <If when={!!info().registryWarning}><SettingsRow separated label={info().registryWarning?.kind === 'npm-network' ? undefined : t('settings.plugins.registry.banner.invalid.title')} description={PLUGIN_WARNING_KEYS[info().registryWarning?.kind || ''] ? t(PLUGIN_WARNING_KEYS[info().registryWarning!.kind]) : ''}>
        <Icon name={info().registryWarning?.kind === 'npm-network' ? 'cloud-off' : info().registryWarning?.tone === 'warning' ? 'alert' : 'error-warning'} size={18} color={info().registryWarning?.tone === 'error' ? token('destructive') : info().registryWarning?.tone === 'warning' ? settingsPalette().offlineDot : settingsPalette().secondaryLabel} />
      </SettingsRow></If>
      <If when={available()}><SettingsRow separated label={isUpdatingNow() ? (latestVersion() ? t('settings.plugins.update.running.toVersion', { version: latestVersion() }) : t('settings.plugins.update.running')) : (latestVersion() ? t('settings.plugins.update.available.toVersion', { version: latestVersion() }) : t('settings.plugins.update.available.title'))} description={!latestVersion() && !isUpdatingNow() ? t('settings.plugins.update.available.description') : undefined}>
        <SettingsActionButton testID="plugin-update" compact label={t(isUpdatingNow() ? 'settings.plugins.update.running' : 'settings.plugins.update.action')} spinning={isUpdatingNow()} active={props.active} disabled={props.disabled || state.busy() || registryState.busy() || isUpdatingNow()} onPress={() => { void updatePackage(); }} />
      </SettingsRow></If>
    </SettingsGroup>
  </>;
}
