import { cleanup, effect, platform, Storage, Text, untracked, View, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { t } from './i18n';
import { Icon } from './Icon';
import { createStore, SettingsConfirmButton, SettingsErrorToast, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsAction, settingsPageLifetime } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { createRetentionController, type RetentionController, type RetentionPreferences, type RetentionResult, type RetentionStorage } from './settings-retention-controller';
import { createRetentionScheduler } from './settings-retention-scheduler';
import type { RetentionAction, RetentionRequest } from './settings-retention-core';
import { RETENTION_DEFAULT_DAYS, RETENTION_MAX_DAYS, RETENTION_MIN_DAYS } from '../ui/src/lib/session-retention-policy';

const nativeOwners = new Map<string, () => boolean>();

/** Call once in the captured Host root. Only this owner may opt into automatic cleanup. */
export function createNativeRetentionOwner(options: { scope: string; current: () => boolean; active: () => boolean; protectedIDs: () => ReadonlySet<string>; autoRun?: boolean; send?: RetentionRequest; storage?: RetentionStorage; now?: () => number }) {
  if (nativeOwners.get(options.scope)?.()) throw new Error('Retention Host root already owned');
  let alive = true;
  const lifetime = settingsPageLifetime(), op = lifetime.operation();
  const current = () => alive && (options.send ? options.current() : lifetime.current());
  nativeOwners.set(options.scope, current);
  const controller = createRetentionController({ ...options, send: options.send ?? op?.request ?? (async () => { throw new Error('Runtime changed'); }), storage: options.storage ?? Storage, current: options.send ? current : op?.current ?? (() => false), available: options.send ? options.active : lifetime.current });
  lifetime.observeOperation(next => { if (!options.send) { controller.replaceLane(next); if (next) { if (controller.snapshot().ready) void controller.resume(); else void controller.load(); } } });
  const scheduler = options.autoRun === true ? createRetentionScheduler(controller, { now: options.now ?? Date.now, set: (delay, run) => setTimeout(run, delay), clear: timer => clearTimeout(timer) }) : null;
  effect(() => { const active = options.send ? options.active() : lifetime.current(); untracked(() => { scheduler?.update(active); if (active && !controller.snapshot().ready) void controller.load(); }); });
  cleanup(() => { alive = false; scheduler?.dispose(); if (nativeOwners.get(options.scope) === current) nativeOwners.delete(options.scope); });
  return controller;
}

/** Section only: main keeps Defaults, deletion confirmation and small-model fields in the existing Sessions page. */
export function SettingsSessionRetentionSection(props: { controller: RetentionController; active: boolean; target?: string; onReveal?: (node: ViewRef) => void }) {
  const controller = props.controller;
  const [s, setS] = createStore({ snap: controller.snapshot(), dirty: false, enabled: false, days: String(RETENTION_DEFAULT_DAYS), action: 'archive' as RetentionAction, formError: false, confirming: false });
  let assigned = controller.captureLane();
  const syncDraft = () => {
    const nextLane = controller.captureLane(), next = controller.snapshot();
    if (nextLane !== assigned) { assigned = nextLane; setS('confirming', false); }
    setS({ snap: next, ...(!s.dirty() ? { enabled: next.preferences.autoDeleteEnabled, days: String(next.preferences.autoDeleteAfterDays), action: next.preferences.sessionRetentionAction } : {}) });
  };
  cleanup(controller.subscribe(syncDraft)); syncDraft();
  const refresh = async () => {
    const op = controller.captureLane();
    if (!op?.current()) return;
    if (!controller.snapshot().ready) await controller.load();
    if (op.current() && props.active && controller.snapshot().ready) await controller.scan();
  };
  effect(() => { const active = props.active; untracked(() => { if (!active) controller.cancel(); else if (!controller.snapshot().ready) void controller.load(); }); });
  const disabled = () => !props.active || s.snap().busy || s.confirming(), controlsDisabled = () => disabled() || !s.snap().ready, admissionBlocked = () => s.snap().admission === 'server-atomic-required';
  const edit = () => { setS({ dirty: true, formError: false }); controller.cancel(); };

  async function save() {
    const op = controller.captureLane(), n = Number(s.days());
    if (!op?.current()) return;
    if (!s.days().trim() || !Number.isFinite(n) || n < RETENTION_MIN_DAYS || n > RETENTION_MAX_DAYS) { setS('formError', true); return; }
    const prefs: RetentionPreferences = { autoDeleteEnabled: s.enabled(), autoDeleteAfterDays: n, sessionRetentionAction: s.action() };
    await controller.save(prefs);
    const p = controller.snapshot().preferences;
    if (op.current() && p.autoDeleteAfterDays === n && p.sessionRetentionAction === s.action() && p.autoDeleteEnabled === s.enabled()) setS('dirty', false);
  }
  async function confirmAction(selected: RetentionAction, count: number, op: NonNullable<ReturnType<RetentionController['captureLane']>>) {
    const res = await showNativeConfirm({ title: t('settings.yuri.sessionRetention.manualCleanup.title'), description: t(selected === 'archive' ? 'settings.yuri.sessionRetention.confirm.archive' : 'settings.yuri.sessionRetention.confirm.delete', { count }), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'clean', label: t(selected === 'archive' ? 'settings.yuri.sessionRetention.action.archive' : 'settings.yuri.sessionRetention.action.delete'), role: selected === 'delete' ? 'destructive' : 'default' }] });
    return res.action === 'clean' && props.active && op.current();
  }
  const withConfirm = (work: (op: NonNullable<ReturnType<RetentionController['captureLane']>>) => Promise<void>) => async () => {
    const op = controller.captureLane();
    if (!op?.current() || disabled() || s.dirty()) return;
    setS('confirming', true);
    try { await work(op); } finally { if (op.current()) setS('confirming', false); }
  };
  const run = withConfirm(async op => {
    if (admissionBlocked()) return;
    const plan = await controller.prepare();
    if (!op.current()) return;
    if (plan && plan.count > 0 && await confirmAction(plan.action, plan.count, op)) { if (op.current()) await controller.confirm(plan); }
    else if (op.current()) controller.cancel();
  });
  const retry = (item: RetentionResult) => withConfirm(async op => {
    if (item.status === 'failed' && admissionBlocked()) return;
    if ((item.status !== 'failed' || await confirmAction(item.action, 1, op)) && op.current()) await controller.retry(item.id);
  })();

  const errorText = () => { const e = s.snap().error; return e ? t(`settings.yuri.sessionRetention.error.${e === 'host-preferences' ? 'hostPreferences' : e}`) : ''; };
  const countText = () => s.snap().count === null ? t('settings.yuri.sessionRetention.state.unknown') : t(s.snap().preferences.sessionRetentionAction === 'archive' ? 'settings.yuri.sessionRetention.manualCleanup.eligibleArchiveNow' : 'settings.yuri.sessionRetention.manualCleanup.eligibleDeleteNow', { count: s.snap().count ?? 0 });

  return <View class="gap-5">
    <SettingsGroup label={t('settings.yuri.sessionRetention.title')} description={t('settings.yuri.sessionRetention.description.safety')} actions={<SettingsConfirmButton testID="retention-save" label={t('settings.plugins.page.action.save')} disabled={controlsDisabled()} onPress={() => { void save(); }} />}>
      <SettingsTarget id="sessions.autoDeleteEnabled" target={props.target} onReveal={props.onReveal}>
        <If when={s.snap().ready} else={() => <SettingsRow label={t('settings.yuri.sessionRetention.field.enableAutoCleanup')} />}>
          <SettingsToggleRow testID="retention-enabled" label={t('settings.yuri.sessionRetention.field.enableAutoCleanup')} accessibilityLabel={t('settings.yuri.sessionRetention.field.enableAutoCleanupAria')} checked={s.enabled()} disabled={controlsDisabled()} onChange={v => { edit(); setS('enabled', v); }} />
        </If>
      </SettingsTarget>
      <SettingsTarget id="sessions.autoDeleteAfterDays" target={props.target} onReveal={props.onReveal}><SettingsRow separated label={t('settings.yuri.sessionRetention.field.retentionPeriod')}>
        <SettingsTextInput testID="retention-days" accessibilityLabel={t('settings.yuri.sessionRetention.field.retentionPeriodAria')} value={s.snap().ready ? s.days() : ''} disabled={controlsDisabled()} keyboardType="number-pad" autoCorrect={false} inputStyle={{ fontVariant: ['tabular-nums'] }} onChange={v => { edit(); setS('days', v); }} />
        <SettingsValue shrink={false}>{t('settings.yuri.sessionRetention.field.days')}</SettingsValue>
        <Button testID="retention-reset" class={platform?.desktop === true ? 'size-7 shrink-0 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : 'size-9 shrink-0 rounded-lg items-center justify-center active:bg-accent disabled:opacity-40'} accessibilityLabel={t('settings.yuri.sessionRetention.actions.resetRetentionAria')} disabled={controlsDisabled() || s.days() === String(RETENTION_DEFAULT_DAYS)} onPress={() => { edit(); setS('days', String(RETENTION_DEFAULT_DAYS)); }}><Icon name="restart" size={platform?.desktop === true ? 14 : 16} /></Button>
      </SettingsRow></SettingsTarget>
      <SettingsTarget id="sessions.sessionRetentionAction" target={props.target} onReveal={props.onReveal}><SettingsRow separated label={t('settings.yuri.sessionRetention.field.whenSessionsExpire')}>
        <SettingsSelect testID="retention-action" label={t('settings.yuri.sessionRetention.field.whenSessionsExpire')} value={s.action()} items={[{ value: 'archive', title: t('settings.yuri.sessionRetention.action.archive') }, { value: 'delete', title: t('settings.yuri.sessionRetention.action.delete') }]} disabled={controlsDisabled()} onChange={v => { if (v === 'archive' || v === 'delete') { edit(); setS('action', v); } }} />
      </SettingsRow></SettingsTarget>
    </SettingsGroup>
    <If when={s.formError()}><Text class="text-sm text-destructive">{t('settings.yuri.sessionRetention.error.invalidDays')}</Text></If>
    <If when={s.snap().ready && !s.snap().hostSynced}><Text testID="retention-unsynced" class="text-sm text-muted-foreground">{t('settings.yuri.sessionRetention.state.unsynced')}</Text></If>
    <SettingsTarget id="sessions.retention-cleanup" target={props.target} onReveal={props.onReveal}>
      <View testID="retention-count"><SettingsField layout="stacked" label={t('settings.yuri.sessionRetention.manualCleanup.title')} description={countText()} descriptionPlacement="outside" footer={<If when={s.snap().ready && admissionBlocked()}><Text class="text-sm text-muted-foreground">{t('settings.yuri.sessionRetention.error.admission')}</Text></If>}>
        <View class="flex-row flex-wrap justify-end gap-2">
          <Button testID="retention-refresh" class={settingsAction} disabled={disabled() || s.dirty()} onPress={() => { void refresh(); }}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.sessionRetention.actions.scan')}</Text></Button>
          <Button testID="retention-run" class={settingsAction} disabled={controlsDisabled() || s.dirty() || s.snap().count === null || admissionBlocked()} onPress={() => { void run(); }}><Text class="text-sm font-medium text-foreground">{t(s.snap().busy ? 'settings.yuri.sessionRetention.actions.cleaningUp' : 'settings.yuri.sessionRetention.actions.runCleanupNow')}</Text></Button>
        </View>
      </SettingsField></View>
      <If when={s.snap().results.length > 0}><SettingsGroup><Each of={s.snap().results}>{(item, i) =>
        <SettingsRow testID={`retention-result-${item().id}`} separated={i() > 0} label={item().id} description={t(item().action === 'archive' ? 'settings.yuri.sessionRetention.action.archive' : 'settings.yuri.sessionRetention.action.delete')} footer={<Text class="text-sm text-muted-foreground">{t(`settings.yuri.sessionRetention.result.${item().status}`)}</Text>}>
          <If when={item().status === 'failed' || item().status === 'uncertain' || item().status === 'ack'}><Button testID={`retention-retry-${item().id}`} class={settingsAction} disabled={disabled() || s.dirty() || item().status === 'failed' && admissionBlocked()} onPress={() => { void retry(item()); }}><Text class="text-sm font-medium text-foreground">{item().status === 'failed' ? t('settings.voice.volcengine.retry') : t('settings.yuri.sessionRetention.actions.verify')}</Text></Button></If>
        </SettingsRow>
      }</Each></SettingsGroup></If>
    </SettingsTarget>
    <SettingsErrorToast testID="retention-error" title={s.snap().error ? errorText() : null} />
  </View>;
}
