import { errMsg } from './model';
import { cleanup, computed, effect, lifecycle, openUrl, Scroll, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { VOLCENGINE_TTS_RESOURCES, VOLCENGINE_TTS_VOICES } from '../ui/src/lib/voice/volcengine-catalog';
import { showNativeConfirm } from './confirm-dialog';
import { t } from './i18n';
import { createScopeLane, createStore } from './kit';
import { NavPage } from './navigation-page';
import type { SettingsCallbacks } from './settings';
import { SettingsBasics } from './settings-basics';
import { createSettingsHeader, SettingsConfirmButton, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, settingsAction, settingsCanvasStyle, settingsPageContent, settingsPalette, type SettingsHostOperation } from './settings-controls';
import { SettingsIntegration } from './settings-integration';
import { SettingsProviders } from './settings-providers';
import type { SettingsVoiceConfirmationState } from './settings-voice-confirm';
import { SettingsVoiceTests } from './settings-voice-test';
import type { VoiceTestAsrAdapter, VoiceTestConfirmation } from './settings-voice-test-core';
import type { SetupTourDetail } from './setup-tour';
import { createSetupTourDoubao, setupTourASRResources } from './setup-tour-voice';
import { publishNativeVoiceSettings } from './voice-settings';

/** Main pushes this as a sibling of NativeSetupTourPage, never wraps either in
 * another NavPage. Existing provider and voice settings retain their ownership. */
export function NativeSetupTourDetailPage(props: SettingsCallbacks & { detail: SetupTourDetail; directory?: string; active: boolean; onComplete: () => void; asrAdapter?: VoiceTestAsrAdapter | null; asrReady?: boolean; operationToken?: SettingsHostOperation | null }) {
  if (props.detail.kind === 'voice' && props.detail.section === 'doubao') return <NativeSetupTourDoubaoPage {...props} />;
  const detail = props.detail, header = createSettingsHeader();
  const title = () => detail.kind === 'provider' ? t('tour.models') : t(detail.section === 'asr' ? 'tour.configureInput' : 'tour.configureReadAloud');
  return <NavPage title={title()} headerBackTitle="" overlayContent class="flex-1" style={header.canvasStyle()} fadeColor={header.fadeColor()} headerRight={header.render()}>
    <If when={detail.kind === 'provider' && !!detail.providerID}><Scroll class="flex-1" contentStyle={settingsPageContent()}>
      <SettingsIntegration integrationID={detail.kind === 'provider' ? detail.providerID || '' : ''} directory={props.directory} disabled={!props.active} />
      <Button class={settingsAction} disabled={!props.active} onPress={() => props.onOpen({ page: 'providers', directory: props.directory })}><Text class="text-foreground">{t('settings.page.providers.title')}</Text></Button>
    </Scroll></If>
    <If when={detail.kind === 'provider' && !detail.providerID}><SettingsProviders {...props} page="providers" active={props.active} /></If>
    <If when={detail.kind === 'voice'}><SettingsBasics {...props} registerHeader={header.register} page="voice" target={detail.kind === 'voice' && detail.section === 'asr' ? 'voice.sttProvider' : 'voice.voiceProvider'} active={props.active} /></If>
  </NavPage>;
}

/** Credential/resource/context form and the existing native audio-test UI. Main
 * supplies the existing recognition adapter; absent capability is unsupported,
 * never silently substituted with device dictation. */
export function NativeSetupTourDoubaoPage(props: Pick<SettingsCallbacks, 'onBack' | 'onOpen'> & { active: boolean; directory?: string; onComplete: () => void; asrAdapter?: VoiceTestAsrAdapter | null; asrReady?: boolean }) {
  const scope = createScopeLane({ active: () => props.active });
  const [ui, setUi] = createStore({ state: { data: {}, changes: {}, draftRevision: 0, ready: false } as SettingsVoiceConfirmationState, busy: false, error: '', notice: '', customResource: false, customVoice: false });
  const active = () => props.active && lifecycle() === 'active' && scope.current(), initial = scope.lane();
  const voice = createSetupTourDoubao({
    send: initial?.request ?? (async () => { throw new Error('host_operation_stale'); }),
    current: scope.current,
    active,
    changed: value => setUi('state', value),
    onConfirmed: raw => { const op = scope.lane(); if (op?.scope && op.current()) publishNativeVoiceSettings(op.scope, raw); },
  });
  const ready = computed(() => ui.state().ready), value = (key: string) => (typeof ui.state().data[key] === 'string' ? ui.state().data[key] as string : ''), disabled = () => !active() || ui.busy() || !ready();

  async function perform(work: () => Promise<void>) {
    if (!scope.current() || ui.busy()) return;
    const captured = scope.lane(); setUi({ busy: true, error: '', notice: '' });
    try { await work(); } catch (cause) { if (captured?.current()) setUi('error', errMsg(cause)); }
    finally { if (scope.displayCurrent()) setUi('busy', false); }
  }
  let previous: ReturnType<typeof scope.lane> | undefined;
  effect(() => {
    const visible = active(), operation = scope.lane();
    untracked(() => { if (operation !== previous) { previous = operation; voice.replaceLane(operation ? { send: operation.request, current: operation.current } : null); } voice.activate(visible); if (visible) void perform(() => voice.load()); });
  });
  cleanup(() => voice.dispose());

  async function confirm(): Promise<VoiceTestConfirmation | null> {
    if (disabled()) return null;
    let receipt: VoiceTestConfirmation | null = null;
    await perform(async () => { try { receipt = await voice.save(); } catch (error) { throw new Error(t(error instanceof Error && error.message === 'setup-tour-api-key-required' ? 'settings.providers.page.toast.apiKeyRequired' : 'tour.operationFailed')); } });
    return active() ? receipt : null;
  }
  const save = async () => { if ((await confirm()) && active()) props.onComplete(); };
  async function back() {
    if (!active() || ui.busy()) return;
    if (!Object.keys(ui.state().changes).length) { props.onBack(); return; }
    const result = await showNativeConfirm({ title: t('filesView.unsaved.title'), description: t('filesView.unsaved.description'), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' }, { id: 'save', label: t('filesView.unsaved.saveChanges') }] });
    if (!active()) return;
    if (result.action === 'discard') props.onBack(); else if (result.action === 'save') await save();
  }
  const customSelectRow = (label: string, field: 'resourceId' | 'voice', flag: 'customResource' | 'customVoice', isCustom: () => boolean, items: () => Array<{ value: string; title: string }>) => <>
    <SettingsRow label={label} separated><SettingsSelect label={label} value={isCustom() ? '$custom' : value(field)} disabled={disabled()} searchable items={[...items(), { value: '$custom', title: t('settings.voice.volcengine.custom') }]} onChange={next => { setUi(flag, next === '$custom'); if (next !== '$custom') voice.update(field, next); }} /></SettingsRow>
    <If when={isCustom()}><SettingsRow separated><SettingsTextInput fullWidth accessibilityLabel={label} value={value(field)} disabled={disabled()} autoCapitalize="none" autoCorrect={false} onChange={next => voice.update(field, next)} /></SettingsRow></If>
  </>;
  const retryLoad = () => !ready() && !!ui.error();

  return <NavPage testID="setup-tour-doubao-page" title={t('tour.configureVoice')} headerBackTitle="" overlayContent popOnBack={false} onBackPress={() => { void back(); }} class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    headerRight={<SettingsConfirmButton inNavigationBar testID="setup-tour-voice-save" status={ui.busy() ? 'saving' : undefined} label={t(retryLoad() ? 'settings.voice.volcengine.retry' : 'settings.common.actions.saveChanges')} icon={retryLoad() ? 'refresh' : 'check'} disabled={!active() || (!ready() && !retryLoad())} onPress={() => { void (retryLoad() ? perform(() => voice.load()) : save()); }} />}>
    <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <If when={ready()}><SettingsGroup label={t('settings.voice.volcengine.name')} description={t('settings.voice.volcengine.asrContextHelp')}>
        <SettingsRow label={t('settings.voice.page.field.apiKey')} description={voice.configured() ? t('tour.saved') : undefined}><SettingsTextInput testID="setup-tour-voice-key" accessibilityLabel={t('settings.voice.page.field.apiKey')} value={value('apiKey')} masked autoCapitalize="none" autoCorrect={false} disabled={disabled()} onChange={next => voice.update('apiKey', next)} /></SettingsRow>
        <SettingsRow separated layout="stacked" description={t('settings.voice.volcengine.keyHelp')}><View class="items-end"><Button class={settingsAction} disabled={disabled()} onPress={() => { if (!disabled()) void perform(async () => { if (!(await openUrl('https://console.volcengine.com/speech/new')).opened) throw new Error(t('tour.operationFailed')); }); }}><Text class="text-sm font-medium text-foreground">{t('settings.voice.volcengine.openLink')}</Text></Button></View></SettingsRow>
        {customSelectRow(t('settings.voice.volcengine.resource'), 'resourceId', 'customResource', () => ui.customResource() || !VOLCENGINE_TTS_RESOURCES.some(i => i.value === value('resourceId')), () => VOLCENGINE_TTS_RESOURCES.map(i => ({ value: i.value, title: i.label })))}
        {customSelectRow(t('settings.voice.volcengine.speaker'), 'voice', 'customVoice', () => ui.customVoice() || value('resourceId') !== 'seed-tts-2.0' || !VOLCENGINE_TTS_VOICES.some(i => i.value === value('voice')), () => value('resourceId') === 'seed-tts-2.0' ? VOLCENGINE_TTS_VOICES.map(i => ({ value: i.value, title: i.label })) : [])}
        <SettingsRow label={t('settings.voice.volcengine.asrResource')} description={t(value('asrResourceId').endsWith('.duration') ? 'settings.voice.volcengine.durationHelp' : 'settings.voice.volcengine.concurrentHelp')} separated><SettingsSelect label={t('settings.voice.volcengine.asrResource')} value={value('asrResourceId')} disabled={disabled()} searchable items={[...setupTourASRResources, ...(!setupTourASRResources.some(i => i.value === value('asrResourceId')) && value('asrResourceId') ? [{ value: value('asrResourceId'), title: value('asrResourceId') }] : [])]} onChange={next => voice.update('asrResourceId', next)} /></SettingsRow>
        <SettingsRow layout="stacked" label={t('settings.voice.volcengine.asrContext')} separated><SettingsTextInput accessibilityLabel={t('settings.voice.volcengine.asrContext')} multiline value={value('asrContext')} disabled={disabled()} onChange={next => voice.update('asrContext', next)} /></SettingsRow>
      </SettingsGroup></If>
      <If when={ready() && props.asrReady !== false}><SettingsVoiceTests tts asr active={active()} current={scope.current} disabled={disabled()} dirty={Object.keys(ui.state().changes).length > 0} draftRevision={ui.state().draftRevision} confirm={confirm} asrAdapter={props.asrAdapter} /></If>
      <Text class="text-xs text-muted-foreground">{t('tour.voiceQuota')}</Text>
    </Scroll>
    <SettingsFeedback state={ui} />
    <View class="flex-row flex-wrap gap-2 p-4" style={{ glassEffect: 'regular' }}><Button class={settingsAction} disabled={disabled()} onPress={() => { void back(); }}><Text class="text-foreground">{t('tour.later')}</Text></Button></View>
  </NavPage>;
}
