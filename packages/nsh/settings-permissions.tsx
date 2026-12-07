import { signal } from 'nsh';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsActionButton, SettingsFeedback, SettingsGroup, SettingsInputRow, SettingsRow, SettingsSelectRow, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { deleteNativeSavedPermission, readNativeSavedPermissions, type NativeSavedPermissionSnapshot } from './settings-saved-permissions-core';

/** Rule order is authoritative: the last matching action/resource rule wins. */
export function SettingsPermissions(props: { rules: Row[]; disabled?: boolean; onChange: (rules: Row[]) => void }) {
  const update = (index: number, patch: Row) => props.onChange(props.rules.map((rule, pos) => pos === index ? { ...rule, ...patch } : rule));
  const action = t('settings.agents.page.permissions.permissionPlaceholder'), resource = t('settings.agents.page.permissions.pattern'), effect = t('settings.agents.page.section.toolPermissions');
  return <SettingsGroup label={effect} description={t('settings.agents.page.permissions.lastMatchHint')}
    actions={<SettingsActionButton label={t('settings.agents.page.permissions.addCustomRule')} disabled={props.disabled} onPress={() => props.onChange([...props.rules, { action: '', resource: '*', effect: 'ask' }])} />}>
    <Each of={props.rules}>{(rule, i) => <>
      <SettingsInputRow label={action} separated={i() > 0} value={text(rule().action)} disabled={props.disabled} onChange={next => update(i(), { action: next })} />
      <SettingsInputRow label={resource} separated value={text(rule().resource)} disabled={props.disabled} onChange={next => update(i(), { resource: next })} />
      <SettingsSelectRow label={effect} separated value={text(rule().effect)} disabled={props.disabled} items={(['allow', 'ask', 'deny'] as const).map(v => ({ value: v, title: t(`settings.common.permission.${v}`) }))}
        footer={<SettingsActionButton label={t('settings.common.actions.delete')} destructive disabled={props.disabled} onPress={() => props.onChange(props.rules.filter((_, pos) => pos !== i()))} />} onChange={next => update(i(), { effect: next })} />
    </>}</Each>
  </SettingsGroup>;
}

export function SettingsSavedPermissions(props: { directory?: string }) {
  const state = settingsPageLifetime(), snapshot = signal<NativeSavedPermissionSnapshot | null>(null);
  const directory = props.directory?.trim() || '', current = () => state.current() && (props.directory?.trim() || '') === directory;
  const load = (op: SettingsOperation | null = state.operation()) => op?.current() ? state.perform(async lane => {
    try { const next = await readNativeSavedPermissions(lane.request, directory, lane.current); if (lane.current() && current()) { snapshot.set(next); state.ready.set(true); } }
    catch { throw new Error(t('settings.permissions.saved.loadFailed')); }
  }, op) : Promise.resolve();
  async function readBack() {
    const op = state.operation();
    if (!op?.current()) return;
    try { const next = await readNativeSavedPermissions(op.request, directory, op.current); if (op.current() && current()) snapshot.set(next); }
    catch { /* The failure toast already reports that the list may be stale. */ }
  }
  if (directory) void load();
  state.observeOperation(op => { if (op && directory) void load(op); });
  return <If when={!!directory && current()}>
    <If when={!!state.error() || !!state.notice()}><SettingsFeedback state={state} /></If>
    <SettingsGroup label={t('settings.permissions.saved.title')}>
      <If when={state.ready() && !snapshot()?.items.length}><SettingsRow description={t('settings.permissions.saved.empty')} /></If>
      <Each of={snapshot()?.items || []} key={item => item.id}>{(item, i) => <SettingsRow label={item().action} description={item().resource} separated={i() > 0}>
        <SettingsActionButton testID={`saved-permission-delete-${item().id}`} label={t('settings.permissions.saved.delete')} destructive disabled={state.busy() || !state.ready()} onPress={() => { void (async () => {
          let failed = false;
          await state.perform(async op => {
            const captured = snapshot(); if (!captured) return;
            try { const next = await deleteNativeSavedPermission(op.request, captured, item().id, op.current); if (op.current() && current()) snapshot.set(next); }
            catch { failed = true; throw new Error(t('settings.permissions.saved.deleteFailed')); }
          });
          // An unconfirmed delete re-reads the Host list instead of offering a retry; the toast keeps the failure visible.
          if (failed) await readBack();
        })(); }} />
      </SettingsRow>}</Each>
    </SettingsGroup>
  </If>;
}
