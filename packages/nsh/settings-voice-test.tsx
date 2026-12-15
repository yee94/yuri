import { cleanup, effect, host, Image, lifecycle, platform, Scroll, signal, Text, untracked, View } from 'nsh';
import { NavPage } from './navigation-page';
import { Button, createNavStack, Dialog, NavStack, TextView } from 'nsh/base';
import { nativeDensity } from './appearance';
import { t } from './i18n';
import { native } from './runtime';
import { SettingsActionButton, SettingsField, settingsAction, settingsActionCompact, settingsCanvasStyle, SettingsGroup, settingsPalette, SettingsRow } from './settings-controls';
import { Icon } from './Icon';
import { NativeSheet } from './native-sheet';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopPalette,
} from './desktop-theme';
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
  const p = () => desktopPalette();
  const isRecording = () => state().asr === 'recording';
  const isFailed = () => state().asr === 'failed';
  const isUnsupported = () => state().asr === 'unsupported';
  const isDisabled = () => props.blocked() || asrBusy() || isUnsupported();
  const hasTranscript = () => !!(state().partial || state().transcript);
  const isSilence = () => state().asr === 'finished' && !state().transcript;
  const statusAccent = () => {
    const pal = p();
    if (isRecording()) return pal.primary;
    if (isFailed()) return pal.error;
    if (asrBusy()) return pal.warning ?? pal.primary;
    if (state().asr === 'finished' && state().transcript) return pal.success ?? pal.primary;
    return pal.mutedForeground ?? pal.foreground;
  };
  const micButtonStyle = () => {
    const pal = p();
    if (isRecording()) {
      return {
        width: 92,
        height: 92,
        borderRadius: 46,
        alignItems: 'center' as const,
        justifyContent: 'center' as const,
        backgroundColor: desktopColorWithAlpha(pal.primary, pal.dark ? 0.24 : 0.14),
        borderWidth: 1.5,
        borderColor: desktopColorWithAlpha(pal.primary, pal.dark ? 0.72 : 0.56),
        opacity: isDisabled() ? 0.42 : 1,
      };
    }
    if (isFailed()) {
      return {
        width: 92,
        height: 92,
        borderRadius: 46,
        alignItems: 'center' as const,
        justifyContent: 'center' as const,
        backgroundColor: desktopColorWithAlpha(pal.error, pal.dark ? 0.18 : 0.10),
        borderWidth: 1,
        borderColor: desktopColorWithAlpha(pal.error, pal.dark ? 0.48 : 0.36),
        opacity: isDisabled() ? 0.42 : 1,
      };
    }
    return {
      width: 92,
      height: 92,
      borderRadius: 46,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      backgroundColor: pal.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.85)',
      borderWidth: 1,
      borderColor: pal.dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.11)',
      opacity: isDisabled() ? 0.42 : 1,
    };
  };
  const micButtonHoverStyle = () => {
    if (isDisabled()) return undefined;
    const pal = p();
    if (isRecording()) {
      return { backgroundColor: desktopColorWithAlpha(pal.primary, pal.dark ? 0.30 : 0.20) };
    }
    if (isFailed()) {
      return { backgroundColor: desktopColorWithAlpha(pal.error, pal.dark ? 0.24 : 0.15) };
    }
    return { backgroundColor: pal.dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.095)' };
  };
  const transcriptCardStyle = () => {
    const pal = p();
    return {
      width: '100%' as const,
      minHeight: 108,
      borderRadius: 14,
      paddingHorizontal: 16,
      paddingVertical: 14,
      backgroundColor: desktopGlassInsetFill(),
      borderWidth: 0.5,
      borderColor: state().asrError
        ? desktopColorWithAlpha(pal.error, 0.38)
        : isRecording()
          ? desktopColorWithAlpha(pal.primary, pal.dark ? 0.38 : 0.30)
          : pal.dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.08)',
      justifyContent: hasTranscript() ? ('flex-start' as const) : ('center' as const),
      alignItems: hasTranscript() ? ('stretch' as const) : ('center' as const),
    };
  };
  const content = <NavStack state={navigation} class="flex-1" style={isDesktop() ? { height: 452 } : undefined}>{() => <NavPage title={t('settings.voice.volcengine.asrTest')} headerBackVisible={false} headerClass="text-foreground" headerStyle={isDesktop() ? undefined : { backgroundColor: settingsPalette().canvas }} onBackPress={close}
    header={isDesktop() ? (
      <View class="flex-row items-center justify-between px-5 py-3.5" style={{ borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() }}>
        <View class="flex-row items-center" style={{ gap: 10 }}>
          <View style={{ width: 24, height: 24, borderRadius: 7, alignItems: 'center', justifyContent: 'center', backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.16 : 0.11) }}>
            <Icon name="mic" size={13} color={p().primary} />
          </View>
          <Text class="text-sm font-semibold text-foreground">{t('settings.voice.volcengine.asrTest')}</Text>
        </View>
        <Button
          onPress={close}
          style={desktopButtonStyle('secondary', 'sm')}
          hoverStyle={desktopButtonHoverStyle('secondary')}
          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
        >
          <Text class="text-xs font-medium text-foreground">{t('settings.common.actions.cancel')}</Text>
        </Button>
      </View>
    ) : (
      <View class="flex-row items-center justify-between p-4">
        <Text class="text-base text-foreground">{t('settings.voice.volcengine.asrTest')}</Text>
        <Button class={settingsAction} onPress={close}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.cancel')}</Text></Button>
      </View>
    )}
    headerRight={<Button testID="settings-voice-asr-close" class={isDesktop() ? 'h-7 px-2.5 rounded-md hover:bg-accent items-center justify-center' : settingsActionCompact} onPress={close} accessibilityLabel={t('settings.common.actions.cancel')}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.cancel')}</Text></Button>}>
    <Scroll class="flex-1" contentClass={isDesktop() ? 'items-center' : 'p-5 gap-5 items-center'} contentStyle={isDesktop() ? { paddingHorizontal: 24, paddingTop: 14, paddingBottom: 18, gap: 12 } : nativeDensity().pages.voiceTest}>
      <Text class="text-xs text-muted-foreground text-center">{t('settings.voice.volcengine.testHelp')}</Text>
      {isDesktop() ? (
        <View class="items-center" style={{ gap: 10 }}>
          <View style={{ position: 'relative', width: 280, height: 160, alignItems: 'center', justifyContent: 'center' }}>
            <Image
              testID="settings-voice-asr-ring-artwork"
              accessible={false}
              src={buildDesktopDictationRingArtworkUri({
                stroke: p().foreground,
                accent: isFailed() ? p().error : p().primary,
                recording: isRecording(),
              })}
              style={{ position: 'absolute', width: 280, height: 160, pointerEvents: 'none' }}
            />
            <View
              accessible={false}
              style={{
                position: 'absolute',
                width: 108,
                height: 108,
                borderRadius: 54,
                pointerEvents: 'none',
                backgroundColor: isRecording()
                  ? desktopColorWithAlpha(p().primary, p().dark ? 0.14 : 0.10)
                  : isFailed()
                    ? desktopColorWithAlpha(p().error, 0.10)
                    : desktopColorWithAlpha(p().primary, p().dark ? 0.05 : 0.04),
                borderWidth: isRecording() ? 1 : 0.5,
                borderColor: isRecording()
                  ? desktopColorWithAlpha(p().primary, p().dark ? 0.42 : 0.30)
                  : p().dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.07)',
              }}
            />
            <Button
              testID="settings-voice-asr-primary"
              disabled={isDisabled()}
              accessibilityLabel={t(voiceTestAsrAction(state()))}
              onPress={props.primary}
              style={micButtonStyle()}
              hoverStyle={micButtonHoverStyle()}
              activeStyle={isDisabled() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
            >
              <Icon
                name={asrBusy() || isFailed() ? 'refresh' : isRecording() ? 'stop' : 'mic'}
                size={isRecording() ? 34 : 38}
                color={isRecording() ? p().primary : isFailed() ? p().error : p().foreground}
              />
            </Button>
          </View>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 7,
              paddingHorizontal: 12,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: isRecording()
                ? desktopColorWithAlpha(p().primary, p().dark ? 0.16 : 0.11)
                : isFailed()
                  ? desktopColorWithAlpha(p().error, p().dark ? 0.16 : 0.10)
                  : desktopGlassInsetFill(),
              borderWidth: 0.5,
              borderColor: isRecording()
                ? desktopColorWithAlpha(p().primary, p().dark ? 0.36 : 0.26)
                : isFailed()
                  ? desktopColorWithAlpha(p().error, 0.34)
                  : p().dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)',
            }}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusAccent() }} />
            <Text
              class="text-xs font-medium"
              style={{
                color: isRecording()
                  ? p().primary
                  : isFailed()
                    ? p().error
                    : p().foreground,
              }}
            >
              {t(voiceTestAsrAction(state()))}
            </Text>
          </View>
        </View>
      ) : (
        <View class="items-center gap-4">
          <Button testID="settings-voice-asr-primary" class="size-28 rounded-full bg-secondary active:bg-accent items-center justify-center disabled:opacity-40" disabled={isDisabled()} accessibilityLabel={t(voiceTestAsrAction(state()))} onPress={props.primary}>
            <Icon name={asrBusy() || isFailed() ? 'refresh' : isRecording() ? 'stop' : 'mic'} size={48} />
          </Button>
          <Text class="text-sm text-muted-foreground">{t(voiceTestAsrAction(state()))}</Text>
        </View>
      )}
      <NativeToast testID="settings-voice-asr-unsupported" message={isUnsupported() ? { kind: 'info', title: t('settings.voice.volcengine.asrTest'), description: t('common.unavailable') } : null} />
      <View class={isDesktop() ? undefined : 'w-full items-center gap-3'} style={isDesktop() ? transcriptCardStyle() : undefined}>
        <If when={isSilence()}>
          <Text testID="settings-voice-asr-silence" class={isDesktop() ? 'text-xs text-muted-foreground text-center' : 'text-sm text-muted-foreground'}>{t('settings.voice.volcengine.silence')}</Text>
        </If>
        <If when={hasTranscript()}>
          <TextView testID="settings-voice-asr-transcript" class="w-full text-foreground" classes={{ paragraph: 'text-base text-foreground' }} document={voiceTestTranscriptDocument(state().partial || state().transcript)} selectable links="report" />
        </If>
        <If when={!!state().asrError}>
          <Text testID="settings-voice-asr-dialog-error" class={isDesktop() ? 'text-xs text-destructive text-center' : 'text-sm text-destructive'}>{props.error()}</Text>
        </If>
        <If when={isDesktop() && !hasTranscript() && !isSilence() && !state().asrError}>
          <View accessible={false} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, height: 26 }}>
            {[8, 16, 24, 14, 10].map(barH => (
              <View
                style={{
                  width: 3,
                  height: barH,
                  borderRadius: 2,
                  backgroundColor: isRecording()
                    ? desktopColorWithAlpha(p().primary, p().dark ? 0.55 : 0.45)
                    : p().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.14)',
                }}
              />
            ))}
          </View>
        </If>
      </View>
    </Scroll>
  </NavPage>}</NavStack>;
  return platform.os === 'android' || isDesktop()
    ? <NativeSheet testID="settings-voice-asr-dialog" open detents={isDesktop() ? [.58] : [.72]} popupStyle={settingsCanvasStyle()} closeOnEscape closeOnBackdropPress closeOnSwipe onOpenChange={event => { if (!event.open) close(); }}>{content}</NativeSheet>
    : <Dialog testID="settings-voice-asr-dialog" open presentation="formSheet" class="flex-1" style={settingsCanvasStyle()} closeOnEscape closeOnBackdropPress closeOnSwipe onOpenChange={event => { if (!event.open) close(); }}>{content}</Dialog>;
}
