import { signal, Text } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsFeedback, SettingsGroup, SettingsRow, settingsAction, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { createCollectionPluginUpdates } from './settings-collection-plugins-core';
import { findRuntimeMatches, nativePluginTarget, readNativePluginInventory, resolveLoadState, resolveEffectivePluginVersion, type PluginRuntimeInfo } from './settings-plugin-runtime-core';

export function SettingsCollectionPlugins(props: { rows: Row[]; ready: boolean; directory?: string; current: () => boolean; onUpdated: () => void; onOpen: (item: Row) => void }) {
  const state = settingsPageLifetime(props.current), inventory = signal<PluginRuntimeInfo[] | null>(null), revision = signal(0);
  let batch: ReturnType<typeof createCollectionPluginUpdates> | undefined;
  const load = async (operation: SettingsOperation | null = state.operation()) => {
    if (!operation?.current()) return;
    await state.perform(async lane => { if (batch) { await batch.reconcile(lane); if (lane.current()) revision.set(revision() + 1); } const next = await readNativePluginInventory(lane.request, props.directory); if (lane.current()) inventory.set(next); }, operation);
  };
  void load(); state.observeOperation(operation => { if (operation) void load(operation); });
  const matches = (item: Row) => { const target = nativePluginTarget(item); return target && inventory() ? findRuntimeMatches(target, inventory()!) : []; };
  const results = () => { revision(); return batch?.results() || []; };
  const status = (item: Row) => {
    if (!inventory()) return t('settings.plugins.status.unknown.description');
    const runtime = matches(item);
    switch (resolveLoadState(runtime).kind) {
      case 'active': return resolveEffectivePluginVersion(runtime) || undefined;
      case 'failed': return t('settings.plugins.status.failed.title');
      default: return t('settings.plugins.status.notReported.description');
    }
  };
  const label = (item: Row) => text(item.spec) || text(item.fileName) || text(item.filename);
  const updateAll = <Button class={settingsAction} disabled={state.busy() || !props.ready} onPress={() => { void state.perform(async lane => {
    if (!batch) batch = createCollectionPluginUpdates(lane.request, props.current, props.directory);
    await batch.update(props.rows, lane);
    if (!lane.current()) return;
    revision.set(revision() + 1); props.onUpdated();
    const next = await readNativePluginInventory(lane.request, props.directory); if (lane.current()) inventory.set(next);
  }); }}><Text class="text-foreground">{t('settings.plugins.sidebar.actions.updateAll')}</Text></Button>;
  return <><SettingsFeedback state={state} retry={() => { void load(); }} />
    <If when={results().some(result => result.state === 'unknown')}><Button class={settingsAction} disabled={state.busy()} onPress={() => { void load(); }}><Text class="text-foreground">{t('sidebarFilesTree.actions.refreshTitle')}</Text></Button></If>
    <If when={props.ready}><SettingsGroup label={t('settings.plugins.sidebar.title')} actions={updateAll}>
      <Each of={props.rows} key={item => text(item.id) || label(item)}>{(item, index) =>
        <SettingsRow separated={index() > 0} label={label(item())} description={status(item())} onLabelPress={() => props.onOpen(item())} />}
      </Each>
      <If when={!props.rows.length}><SettingsRow label={t('settings.plugins.sidebar.empty.title')} description={t('settings.plugins.sidebar.empty.description')} /></If>
    </SettingsGroup></If>
    <If when={results().length > 0}>
      <SettingsGroup><Each of={results()} key={result => result.id}>{(result, index) =>
        <SettingsRow separated={index() > 0} label={result().state === 'updated' ? t('settings.plugins.update.toast.done', { name: result().id }) : result().id}
          description={result().message || (result().state === 'updated' ? undefined : t('settings.plugins.status.unknown.description'))} />}
      </Each></SettingsGroup>
    </If>
  </>;
}
