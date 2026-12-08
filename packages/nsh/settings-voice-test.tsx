import { cleanup, effect, host, Image, lifecycle, platform, Scroll, signal, Text, untracked, View } from 'nsh';
import { NavPage } from './navigation-page';
import { Button, createNavStack, Dialog, NavStack, TextView } from 'nsh/base';
import { nativeDensity } from './appearance';
import { t } from './i18n';
import { native } from './runtime';
import { SettingsActionButton, SettingsField, settingsAction, settingsActionCompact, settingsCanvasStyle, SettingsGroup, settingsPalette, SettingsRow } from './settings-controls';
import { Icon } from './Icon';
import { NativeSheet } from './native-sheet';
import { desktopGlassDividerColor, desktopPalette } from './desktop-theme';
import { buildDesktopDictationRingArtworkUri } from './desktop-illustrations';
import { NativeToast } from './error-notice';
import { createSettingsVoiceTestController, type VoiceTestAsrAdapter, type VoiceTestConfirmation, type VoiceTestKind, type VoiceTestState } from './settings-voice-test-core';
import { voiceTestAsrAction, voiceTestErrorLabels } from './settings-voice-test-labels';
import { voiceTestTranscriptDocument } from './settings-voice-test-presentation';

let owners = 0;
export type SettingsVoiceTestProps = {
  tts: boolean; asr: boolean; active?: boolean; current: () => boolean; disabled: boolean; dirty: boolean; draftRevision: number;
  /** Save + successful authoritative GET. Return null on failed/unconfirmed writes or an edited draft. */
  confirm: (kind: VoiceTestKind) => Promise<VoiceTestConfirmation | null>;
  /** Null until configured-provider native microphone/Host transport is implemented. Never substitute Speech.start. */
  asrAdapter?: VoiceTestAsrAdapter | null;
  call?: (name: string, data: Record<string, unknown>) => Promise<unknown>;
};

/** Settings testing is independent of Chat's visibility/input mode and owns no settings or credentials. */
export function SettingsVoiceTests(props: SettingsVoiceTestProps) {
  const controller = createSettingsVoiceTestController({
    owner: `settings-voice-${++owners}`, current: props.current, dirty: () => props.dirty,
    draftRevision: () => props.draftRevision, disabled: () => props.disabled, allowed: kind => kind === 'tts' ? props.tts : props.asr,
    confirm: kind => props.confirm(kind), call: props.call ?? ((name, body) => name === 'speech.segment' ? native(name, body, { timeout: 0 }) : native(name, body)), asr: props.asrAdapter ?? null,
    previewText: s => s.voiceProvider === 'openai-compatible' ? t('settings.voice.page.preview.customServerLine')
      : t('settings.voice.page.preview.voiceLine', { voiceName: s.voiceProvider === 'openai' ? s.openaiVoice : s.voiceProvider === 'say' ? s.sayVoice : s.voiceProvider === 'local' ? String(s.localTtsVoiceId) : s.voiceProvider === 'browser' && s.browserVoice ? s.browserVoice : 'Yuri' }),
    changed: value => state.set(value),
  });
  const state = signal(controller.snapshot());
  const subscriptions = ['speech.playing', 'speech.invalidated'].map(name => host.on(name, value => controller.event(name, value)));
  effect(() => {
    const active = props.active !== false && lifecycle() === 'active' && props.current();
    props.dirty; props.draftRevision; props.tts; props.asr;
    untracked(() => controller.activate(active));
  });
  cleanup(() => { subscriptions.forEach(stop => stop()); void controller.dispose(); });
  const blocked = () => props.disabled || props.active === false || !props.current() || lifecycle() !== 'active';
  const previewActive = () => ['saving', 'loading', 'playing', 'stopping'].includes(state().tts);
  const primary = () => { if (state().asr === 'recording') void controller.finishAsr(); else if (state().asr === 'failed') void controller.retryAsr(); else void controller.startAsr(); };
  const error = (kind: VoiceTestKind) => { const code = kind === 'tts' ? state().ttsError : state().asrError; return code ? t(voiceTestErrorLabels[code]) : ''; };
  const isDesktop = () => platform?.desktop === true;
  if (isDesktop()) {
    return <View class="flex-col min-w-0" style={{ gap: nativeDensity().settings.page.gap }}>
      <If when={props.tts || props.asr}><SettingsGroup>
        <If when={props.tts}><SettingsRow label={t('settings.voice.page.actions.preview')} footer={<If when={!!state().ttsError}><Text testID="settings-voice-preview-error" class="text-xs text-destructive">{error('tts')}</Text></If>}>
          <SettingsActionButton compact icon={previewActive() ? 'stop' : 'play'} testID="settings-voice-preview" label={t(previewActive() ? 'settings.voice.volcengine.stop' : 'settings.voice.page.actions.preview')} accessibilityLabel={t(previewActive() ? 'settings.voice.volcengine.stop' : 'settings.voice.page.actions.preview')} disabled={state().tts === 'stopping' || !previewActive() && blocked()} onPress={() => { void controller.preview(); }} />
        </SettingsRow></If>
        <If when={props.asr}><SettingsRow separated={props.tts} label={t('settings.voice.volcengine.asrTest')} description={t('settings.voice.volcengine.testHelp')} footer={<If when={!!state().asrError && !state().asrOpen}><Text testID="settings-voice-asr-error" class="text-xs text-destructive">{error('asr')}</Text></If>}>
          <SettingsActionButton compact icon="mic" testID="settings-voice-asr-open" label={t('settings.voice.volcengine.asrTest')} disabled={blocked() || state().asr === 'saving'} onPress={() => { void controller.openAsr(); }} />
        </SettingsRow></If>
      </SettingsGroup></If>
      <If when={state().asrOpen}><SettingsVoiceAsrTestDialog state={state} controller={controller} blocked={blocked} primary={primary} error={() => error('asr')} /></If>
    </View>;
  }
  return <View class="flex-col min-w-0" style={{ gap: nativeDensity().settings.page.gap }}>
    <If when={props.tts}><SettingsField layout="stacked">
      <SettingsActionButton testID="settings-voice-preview" label={t(previewActive() ? 'settings.voice.volcengine.stop' : 'settings.voice.page.actions.preview')} accessibilityLabel={t(previewActive() ? 'settings.voice.volcengine.stop' : 'settings.voice.page.actions.preview')} disabled={state().tts === 'stopping' || !previewActive() && blocked()} onPress={() => { void controller.preview(); }} />
      <If when={!!state().ttsError}><Text testID="settings-voice-preview-error" class="text-sm text-destructive">{error('tts')}</Text></If>
    </SettingsField></If>
    <If when={props.asr}><SettingsField layout="stacked" description={t('settings.voice.volcengine.testHelp')} descriptionPlacement="outside">
      <SettingsActionButton testID="settings-voice-asr-open" label={t('settings.voice.volcengine.asrTest')} disabled={blocked() || state().asr === 'saving'} onPress={() => { void controller.openAsr(); }} />
      <If when={!!state().asrError && !state().asrOpen}><Text testID="settings-voice-asr-error" class="text-sm text-destructive">{error('asr')}</Text></If>
    </SettingsField></If>
    <If when={state().asrOpen}><SettingsVoiceAsrTestDialog state={state} controller={controller} blocked={blocked} primary={primary} error={() => error('asr')} /></If>
  </View>;
}

/** Each native presentation captures its close identity; a delayed old swipe cannot dismiss a quick reopen. */
function SettingsVoiceAsrTestDialog(props: { state: () => VoiceTestState; controller: ReturnType<typeof createSettingsVoiceTestController>; blocked: () => boolean; primary: () => void; error: () => string }) {
  const revision = props.state().asrRevision, navigation = createNavStack(['asr']), state = props.state;
  const asrBusy = () => ['saving', 'starting', 'processing'].includes(state().asr);
  const close = () => { void props.controller.closeAsr(revision); };
  const isDesktop = () => platform?.desktop === true;
  const content = <NavStack state={navigation} class="flex-1">{() => <NavPage title={t('settings.voice.volcengine.asrTest')} headerBackVisible={false} headerClass="text-foreground" headerStyle={isDesktop() ? undefined : { backgroundColor: settingsPalette().canvas }} onBackPress={close}
    header={<View class={isDesktop() ? 'flex-row items-center justify-between px-4 py-3' : 'flex-row items-center justify-between p-4'} style={isDesktop() ? { borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() } : undefined}><Text class={isDesktop() ? 'text-sm font-semibold text-foreground' : 'text-base text-foreground'}>{t('settings.voice.volcengine.asrTest')}</Text><Button class={settingsAction} onPress={close}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.cancel')}</Text></Button></View>}
    headerRight={<Button testID="settings-voice-asr-close" class={isDesktop() ? 'h-7 px-2.5 rounded-md hover:bg-accent items-center justify-center' : settingsActionCompact} onPress={close} accessibilityLabel={t('settings.common.actions.cancel')}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.cancel')}</Text></Button>}>
    <Scroll class="flex-1" contentClass="p-5 gap-5 items-center" contentStyle={nativeDensity().pages.voiceTest}>
      <Text class="text-xs text-muted-foreground">{t('settings.voice.volcengine.testHelp')}</Text>
      {isDesktop() ? (
        <View style={{ position: 'relative', width: 144, height: 144, alignItems: 'center', justifyContent: 'center' }}>
          <Image
            testID="settings-voice-asr-ring-artwork"
            accessible={false}
            src={buildDesktopDictationRingArtworkUri({
              stroke: desktopPalette().foreground,
              accent: desktopPalette().primary,
              recording: state().asr === 'recording',
            })}
            style={{ position: 'absolute', width: 144, height: 144, pointerEvents: 'none' }}
          />
          <Button testID="settings-voice-asr-primary" class="size-28 rounded-full hover:bg-accent active:bg-accent items-center justify-center disabled:opacity-40" disabled={props.blocked() || asrBusy() || state().asr === 'unsupported'} accessibilityLabel={t(voiceTestAsrAction(state()))} onPress={props.primary}>
            <Icon name={asrBusy() || state().asr === 'failed' ? 'refresh' : state().asr === 'recording' ? 'stop' : 'mic'} size={44} color={state().asr === 'recording' ? desktopPalette().primary : desktopPalette().foreground} />
          </Button>
        </View>
      ) : (
        <Button testID="settings-voice-asr-primary" class="size-28 rounded-full bg-secondary active:bg-accent items-center justify-center disabled:opacity-40" disabled={props.blocked() || asrBusy() || state().asr === 'unsupported'} accessibilityLabel={t(voiceTestAsrAction(state()))} onPress={props.primary}>
          <Icon name={asrBusy() || state().asr === 'failed' ? 'refresh' : state().asr === 'recording' ? 'stop' : 'mic'} size={48} />
        </Button>
      )}
      <Text class="text-sm text-muted-foreground">{t(voiceTestAsrAction(state()))}</Text>
      <NativeToast testID="settings-voice-asr-unsupported" message={state().asr === 'unsupported' ? { kind: 'info', title: t('settings.voice.volcengine.asrTest') } : null} />
      <If when={state().asr === 'finished' && !state().transcript}><Text testID="settings-voice-asr-silence" class="text-sm text-muted-foreground">{t('settings.voice.volcengine.silence')}</Text></If>
      <If when={!!(state().partial || state().transcript)}><TextView testID="settings-voice-asr-transcript" class="w-full text-foreground" classes={{ paragraph: 'text-base text-foreground' }} document={voiceTestTranscriptDocument(state().partial || state().transcript)} selectable links="report" /></If>
      <If when={!!state().asrError}><Text testID="settings-voice-asr-dialog-error" class="text-sm text-destructive">{props.error()}</Text></If>
    </Scroll>
  </NavPage>}</NavStack>;
  return platform.os === 'android' || isDesktop()
    ? <NativeSheet testID="settings-voice-asr-dialog" open detents={[.72]} popupStyle={settingsCanvasStyle()} closeOnEscape closeOnBackdropPress closeOnSwipe onOpenChange={event => { if (!event.open) close(); }}>{content}</NativeSheet>
    : <Dialog testID="settings-voice-asr-dialog" open presentation="formSheet" class="flex-1" style={settingsCanvasStyle()} closeOnEscape closeOnBackdropPress closeOnSwipe onOpenChange={event => { if (!event.open) close(); }}>{content}</Dialog>;
}
