import { signal, Text } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, settingsAction, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { deleteNativeSavedPermission, readNativeSavedPermissions, type NativeSavedPermissionSnapshot } from './settings-saved-permissions-core';

/** Rule order is authoritative: the last matching action/resource rule wins. */
export function SettingsPermissions(props: { rules: Row[]; disabled?: boolean; onChange: (rules: Row[]) => void }) {
  function update(index: number, patch: Row) { props.onChange(props.rules.map((rule, position) => position === index ? { ...rule, ...patch } : rule)); }
  const action = t('settings.agents.page.permissions.permissionPlaceholder');
  const resource = t('settings.agents.page.permissions.pattern');
  const effect = t('settings.agents.page.section.toolPermissions');
  return <SettingsGroup label={effect} description={t('settings.agents.page.permissions.lastMatchHint')}
    actions={<Button class={settingsAction} disabled={props.disabled}
      onPress={() => props.onChange([...props.rules, { action: '', resource: '*', effect: 'ask' }])}><Text class="text-sm font-medium text-foreground">{t('settings.agents.page.permissions.addCustomRule')}</Text></Button>}>
      <Each of={props.rules}>{(rule, index) => <>
        <SettingsRow label={action} separated={index() > 0}>
          <SettingsTextInput accessibilityLabel={action} value={text(rule().action)} disabled={props.disabled} autoCapitalize="none" autoCorrect={false}
            onChange={next => update(index(), { action: next })} />
        </SettingsRow>
        <SettingsRow label={resource} separated>
          <SettingsTextInput accessibilityLabel={resource} value={text(rule().resource)} disabled={props.disabled} autoCapitalize="none" autoCorrect={false}
            onChange={next => update(index(), { resource: next })} />
        </SettingsRow>
        <SettingsRow label={effect} separated footer={<Button class={settingsAction} disabled={props.disabled}
          onPress={() => props.onChange(props.rules.filter((_, position) => position !== index()))}><Text class="text-sm font-medium text-destructive">{t('settings.common.actions.delete')}</Text></Button>}>
          <SettingsSelect label={effect} value={text(rule().effect)} disabled={props.disabled}
            items={(['allow', 'ask', 'deny'] as const).map(value => ({ value, title: t(`settings.common.permission.${value}`) }))}
            onChange={next => update(index(), { effect: next })} />
        </SettingsRow>
      </>}</Each>
  </SettingsGroup>;
}

export function SettingsSavedPermissions(props: { directory?: string }) {
  const state = settingsPageLifetime(), snapshot = signal<NativeSavedPermissionSnapshot | null>(null);

  const directory = props.directory?.trim() || '';
  const current = () => state.current() && (props.directory?.trim() || '') === directory;
  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      try {
        const next = await readNativeSavedPermissions(operation.request, directory, operation.current);
        if ((operation.current() && current())) { snapshot.set(next); state.ready.set(true); }
      } catch { throw new Error(t('settings.permissions.saved.loadFailed')); }
    }, operation);
  }
  async function readBack() {
    const operation = state.operation();
    if (!operation?.current()) return;
    try {
      const next = await readNativeSavedPermissions(operation.request, directory, operation.current);
      if (operation.current() && current()) snapshot.set(next);
    } catch { /* The failure toast already reports that the list may be stale. */ }
  }
  if (directory) void load();
  state.observeOperation(operation => { if (operation && directory) void load(operation); });
  return <If when={!!directory && current()}>
    <If when={!!state.error() || !!state.notice()}><SettingsFeedback state={state} /></If>
    <SettingsGroup label={t('settings.permissions.saved.title')}>
      <If when={state.ready() && !snapshot()?.items.length}><SettingsRow description={t('settings.permissions.saved.empty')} /></If>
      <Each of={snapshot()?.items || []} key={item => item.id}>{(item, index) => <SettingsRow label={item().action} description={item().resource} separated={index() > 0}>
      <Button testID={`saved-permission-delete-${item().id}`} class={settingsAction} disabled={state.busy() || !state.ready()} onPress={() => { void (async () => {
        let failed = false;
        await state.perform(async (operation) => {
          const captured = snapshot();
          if (!captured) return;
          try { const next = await deleteNativeSavedPermission(operation.request, captured, item().id, operation.current); if ((operation.current() && current())) snapshot.set(next); }
          catch { failed = true; throw new Error(t('settings.permissions.saved.deleteFailed')); }
        });
        // An unconfirmed delete re-reads the Host list instead of offering a retry; the toast keeps the failure visible.
        if (failed) await readBack();
      })(); }}><Text class="text-destructive">{t('settings.permissions.saved.delete')}</Text></Button>
      </SettingsRow>}</Each>
    </SettingsGroup>
  </If>;
}
