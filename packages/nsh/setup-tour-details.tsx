import { cleanup, computed, effect, lifecycle, openUrl, Scroll, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { NavPage } from './navigation-page';
import { VOLCENGINE_TTS_RESOURCES, VOLCENGINE_TTS_VOICES } from '../ui/src/lib/voice/volcengine-catalog';
import { t } from './i18n';
import type { SettingsCallbacks } from './settings';
import { SettingsBasics } from './settings-basics';
import { SettingsIntegration } from './settings-integration';
import { SettingsProviders } from './settings-providers';
import { createSettingsHeader, SettingsConfirmButton, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, settingsAction, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, settingsPalette, type SettingsHostOperation } from './settings-controls';
import { createSetupTourDoubao, setupTourASRResources } from './setup-tour-voice';
import type { SetupTourDetail } from './setup-tour';
import type { SettingsVoiceConfirmationState } from './settings-voice-confirm';
import { SettingsVoiceTests } from './settings-voice-test';
import type { VoiceTestAsrAdapter, VoiceTestConfirmation } from './settings-voice-test-core';

/** Main pushes this as a sibling of NativeSetupTourPage, never wraps either in
 * another NavPage. Existing provider and voice settings retain their ownership. */
export function NativeSetupTourDetailPage(props: SettingsCallbacks & {
  detail: SetupTourDetail; directory?: string; active: boolean; onComplete: () => void; asrAdapter?: VoiceTestAsrAdapter | null; asrReady?: boolean; operationToken?: SettingsHostOperation | null;
}) {
  if (props.detail.kind === 'voice' && props.detail.section === 'doubao') return <NativeSetupTourDoubaoPage {...props} />;
  const detail = props.detail;
  const header = createSettingsHeader();
  const title = () => detail.kind === 'provider' ? t('tour.models') : t(detail.section === 'asr' ? 'tour.configureInput' : 'tour.configureReadAloud');
  return <NavPage title={title()} headerBackTitle="" overlayContent class="flex-1" style={header.canvasStyle()} fadeColor={header.fadeColor()} headerRight={header.render()}>
    <If when={detail.kind === 'provider' && !!detail.providerID}>
      <Scroll class="flex-1" contentStyle={settingsPageContent()}><SettingsIntegration integrationID={detail.kind === 'provider' ? detail.providerID || '' : ''} directory={props.directory} disabled={!props.active} />
        <Button class={settingsAction} disabled={!props.active} onPress={() => props.onOpen({ page: 'providers', directory: props.directory })}><Text class="text-foreground">{t('settings.page.providers.title')}</Text></Button>
      </Scroll>
    </If>
    <If when={detail.kind === 'provider' && !detail.providerID}><SettingsProviders {...props} page="providers" active={props.active} /></If>
    <If when={detail.kind === 'voice'}><SettingsBasics {...props} registerHeader={header.register} page="voice" target={detail.kind === 'voice' && detail.section === 'asr' ? 'voice.sttProvider' : 'voice.voiceProvider'} active={props.active} /></If>
  </NavPage>;
}

/** Credential/resource/context form and the existing native audio-test UI. Main
 * supplies the existing recognition adapter; absent capability is unsupported,
 * never silently substituted with device dictation. */
export function NativeSetupTourDoubaoPage(props: Pick<SettingsCallbacks, 'onBack' | 'onOpen'> & { active: boolean; directory?: string; onComplete: () => void; asrAdapter?: VoiceTestAsrAdapter | null; asrReady?: boolean }) {
  const life = settingsPageLifetime(() => props.active && lifecycle() === 'active');
  const state = signal<SettingsVoiceConfirmationState>({ data: {}, changes: {}, draftRevision: 0, ready: false });
  const active = () => props.active && lifecycle() === 'active' && life.current();
  const initial = life.operation();
  const voice = createSetupTourDoubao({ send: initial?.request ?? (async () => { throw new Error('host_operation_stale'); }), current: life.current, active, changed: value => state.set(value) });
  const ready = computed(() => state().ready);
  const customResource = signal(false), customVoice = signal(false);
  const value = (key: string) => typeof state().data[key] === 'string' ? state().data[key] as string : '';
  const disabled = () => !active() || life.busy() || !ready();
  let previous: ReturnType<typeof life.operation> | undefined;
  effect(() => { const visible = active(), operation = life.operation(); untracked(() => {
    if (operation !== previous) { previous = operation; voice.replaceLane(operation ? { send: operation.request, current: operation.current } : null); }
    voice.activate(visible); if (visible) void life.perform(() => voice.load());
  }); });
  cleanup(() => voice.dispose());
  async function confirm(): Promise<VoiceTestConfirmation | null> {
    if (disabled()) return null;
    let receipt: VoiceTestConfirmation | null = null;
    await life.perform(async () => {
      try { receipt = await voice.save(); }
      catch (error) { throw new Error(t(error instanceof Error && error.message === 'setup-tour-api-key-required' ? 'settings.providers.page.toast.apiKeyRequired' : 'tour.operationFailed')); }
    });
    return active() ? receipt : null;
  }
  async function save() {
    const receipt = await confirm();
    if (receipt && active()) props.onComplete();
  }
  async function back() {
    if (!active() || life.busy()) return;
    if (!Object.keys(state().changes).length) { props.onBack(); return; }
    const result = await showNativeConfirm({ title: t('filesView.unsaved.title'), description: t('filesView.unsaved.description'), actions: [
      { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
      { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' },
      { id: 'save', label: t('filesView.unsaved.saveChanges') },
    ] });
    if (!active()) return;
    if (result.action === 'discard') props.onBack();
    else if (result.action === 'save') await save();
  }
  async function consoleLink() {
    if (disabled()) return;
    await life.perform(async () => { if (!(await openUrl('https://console.volcengine.com/speech/new')).opened) throw new Error(t('tour.operationFailed')); });
  }
  const customTTSResource = () => customResource() || !VOLCENGINE_TTS_RESOURCES.some(item => item.value === value('resourceId'));
  const customTTSSpeaker = () => customVoice() || value('resourceId') !== 'seed-tts-2.0' || !VOLCENGINE_TTS_VOICES.some(item => item.value === value('voice'));
  const retryLoad = () => !ready() && !!life.error();
  return <NavPage testID="setup-tour-doubao-page" title={t('tour.configureVoice')} headerBackTitle="" overlayContent popOnBack={false} onBackPress={() => { void back(); }}
    class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    headerRight={<SettingsConfirmButton inNavigationBar testID="setup-tour-voice-save" status={life.busy() ? 'saving' : undefined}
      label={t(retryLoad() ? 'settings.voice.volcengine.retry' : 'settings.common.actions.saveChanges')} icon={retryLoad() ? 'refresh' : 'check'}
      disabled={!active() || (!ready() && !retryLoad())} onPress={() => { if (retryLoad()) void life.perform(() => voice.load()); else void save(); }} />}>
    <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <If when={ready()}><SettingsGroup label={t('settings.voice.volcengine.name')} description={t('settings.voice.volcengine.asrContextHelp')}>
        <SettingsRow label={t('settings.voice.page.field.apiKey')} description={voice.configured() ? t('tour.saved') : undefined}>
          <SettingsTextInput testID="setup-tour-voice-key" accessibilityLabel={t('settings.voice.page.field.apiKey')} value={value('apiKey')} masked autoCapitalize="none" autoCorrect={false} disabled={disabled()} onChange={next => voice.update('apiKey', next)} />
        </SettingsRow>
        <SettingsRow separated layout="stacked" description={t('settings.voice.volcengine.keyHelp')}>
          <View class="items-end"><Button class={settingsAction} disabled={disabled()} onPress={() => { void consoleLink(); }}><Text class="text-sm font-medium text-foreground">{t('settings.voice.volcengine.openLink')}</Text></Button></View>
        </SettingsRow>
        <SettingsRow label={t('settings.voice.volcengine.resource')} separated>
          <SettingsSelect label={t('settings.voice.volcengine.resource')} value={customTTSResource() ? '$custom' : value('resourceId')} disabled={disabled()} searchable items={[...VOLCENGINE_TTS_RESOURCES.map(item => ({ value: item.value, title: item.label })), { value: '$custom', title: t('settings.voice.volcengine.custom') }]} onChange={next => { customResource.set(next === '$custom'); if (next !== '$custom') voice.update('resourceId', next); }} />
        </SettingsRow>
        <If when={customTTSResource()}><SettingsRow separated><SettingsTextInput fullWidth accessibilityLabel={t('settings.voice.volcengine.resource')} value={value('resourceId')} disabled={disabled()} autoCapitalize="none" autoCorrect={false} onChange={next => voice.update('resourceId', next)} /></SettingsRow></If>
        <SettingsRow label={t('settings.voice.volcengine.speaker')} separated>
          <SettingsSelect label={t('settings.voice.volcengine.speaker')} value={customTTSSpeaker() ? '$custom' : value('voice')} disabled={disabled()} searchable items={[...(value('resourceId') === 'seed-tts-2.0' ? VOLCENGINE_TTS_VOICES.map(item => ({ value: item.value, title: item.label })) : []), { value: '$custom', title: t('settings.voice.volcengine.custom') }]} onChange={next => { customVoice.set(next === '$custom'); if (next !== '$custom') voice.update('voice', next); }} />
        </SettingsRow>
        <If when={customTTSSpeaker()}><SettingsRow separated><SettingsTextInput fullWidth accessibilityLabel={t('settings.voice.volcengine.speaker')} value={value('voice')} disabled={disabled()} autoCapitalize="none" autoCorrect={false} onChange={next => voice.update('voice', next)} /></SettingsRow></If>
        <SettingsRow label={t('settings.voice.volcengine.asrResource')} description={t(value('asrResourceId').endsWith('.duration') ? 'settings.voice.volcengine.durationHelp' : 'settings.voice.volcengine.concurrentHelp')} separated>
          <SettingsSelect label={t('settings.voice.volcengine.asrResource')} value={value('asrResourceId')} disabled={disabled()} searchable items={[...setupTourASRResources, ...(!setupTourASRResources.some(item => item.value === value('asrResourceId')) && value('asrResourceId') ? [{ value: value('asrResourceId'), title: value('asrResourceId') }] : [])]} onChange={next => voice.update('asrResourceId', next)} />
        </SettingsRow>
        <SettingsRow layout="stacked" label={t('settings.voice.volcengine.asrContext')} separated>
          <SettingsTextInput accessibilityLabel={t('settings.voice.volcengine.asrContext')} multiline value={value('asrContext')} disabled={disabled()} onChange={next => voice.update('asrContext', next)} />
        </SettingsRow>
      </SettingsGroup></If>
      <If when={ready() && props.asrReady !== false}><SettingsVoiceTests tts asr active={active()} current={life.current} disabled={disabled()} dirty={Object.keys(state().changes).length > 0} draftRevision={state().draftRevision} confirm={confirm} asrAdapter={props.asrAdapter} /></If>
      <Text class="text-xs text-muted-foreground">{t('tour.voiceQuota')}</Text>
    </Scroll>
    <SettingsFeedback state={life} />
    <View class="flex-row flex-wrap gap-2 p-4" style={{ glassEffect: 'regular' }}>
      <Button class={settingsAction} disabled={disabled()} onPress={() => { void back(); }}><Text class="text-foreground">{t('tour.later')}</Text></Button>
    </View>
  </NavPage>;
}
