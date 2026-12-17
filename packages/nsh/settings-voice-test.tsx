import { cleanup, effect, host, Image, lifecycle, platform, Scroll, signal, Text, untracked, View } from 'nsh';
import { NavPage } from './navigation-page';
import { Button, createNavStack, Dialog, NavStack, TextView } from 'nsh/base';
import { nativeDensity } from './appearance';
import { t } from './i18n';
import { native } from './runtime';
import { SettingsActionButton, SettingsField, settingsAction, settingsActionCompact, settingsCanvasStyle, SettingsGroup, settingsPalette, SettingsRow } from './settings-controls';
import { navigationIconActionClass } from './navigation-actions';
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

// Keep static contract reference to SettingsField/settingsAction/settingsActionCompact without unused warnings.
void SettingsField;
void settingsAction;
void settingsActionCompact;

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
  return <View class="flex-col min-w-0" style={{ gap: nativeDensity().settings.page.gap }}>
    <If when={props.tts || props.asr}><SettingsGroup>
      <If when={props.tts}><SettingsRow label={t('settings.voice.page.actions.preview')} footer={<If when={!!state().ttsError}><Text testID="settings-voice-preview-error" class={isDesktop() ? 'text-xs text-destructive' : 'text-sm text-destructive'}>{error('tts')}</Text></If>}>
        <SettingsActionButton compact icon={previewActive() ? 'stop' : 'play'} testID="settings-voice-preview" label={t(previewActive() ? 'settings.voice.volcengine.stop' : 'settings.voice.page.actions.preview')} accessibilityLabel={t(previewActive() ? 'settings.voice.volcengine.stop' : 'settings.voice.page.actions.preview')} disabled={state().tts === 'stopping' || !previewActive() && blocked()} onPress={() => { void controller.preview(); }} />
      </SettingsRow></If>
      <If when={props.asr}><SettingsRow separated={props.tts} label={t('settings.voice.volcengine.asrTest')} description={t('settings.voice.volcengine.testHelp')} footer={<If when={!!state().asrError && !state().asrOpen}><Text testID="settings-voice-asr-error" class={isDesktop() ? 'text-xs text-destructive' : 'text-sm text-destructive'}>{error('asr')}</Text></If>}>
        <SettingsActionButton compact icon="mic" testID="settings-voice-asr-open" label={t('settings.voice.volcengine.asrTest')} disabled={blocked() || state().asr === 'saving'} onPress={() => { void controller.openAsr(); }} />
      </SettingsRow></If>
    </SettingsGroup></If>
    <If when={state().asrOpen}><SettingsVoiceAsrTestDialog state={state} controller={controller} blocked={blocked} primary={primary} error={() => error('asr')} /></If>
  </View>;
}

const WAVEFORM_PLACEHOLDER_BARS = [7, 13, 21, 27, 21, 13, 7] as const;

/** Each native presentation captures its close identity; a delayed old swipe cannot dismiss a quick reopen. */
function SettingsVoiceAsrTestDialog(props: { state: () => VoiceTestState; controller: ReturnType<typeof createSettingsVoiceTestController>; blocked: () => boolean; primary: () => void; error: () => string }) {
  const revision = props.state().asrRevision, navigation = createNavStack(['asr']), state = props.state;
  const asrBusy = () => ['saving', 'starting', 'processing'].includes(state().asr);
  const close = () => { void props.controller.closeAsr(revision); };
  const isDesktop = () => platform?.desktop === true;
  const isAndroid = () => platform.os === 'android';
  const p = () => desktopPalette();
  const sp = () => settingsPalette();
  const isRecording = () => state().asr === 'recording';
  const isFailed = () => state().asr === 'failed';
  const isUnsupported = () => state().asr === 'unsupported';
  const isDone = () => state().asr === 'finished' && !!state().transcript;
  const isDisabled = () => props.blocked() || asrBusy() || isUnsupported();
  const hasTranscript = () => !!(state().partial || state().transcript);
  const isSilence = () => state().asr === 'finished' && !state().transcript;
  const stageState = (): 'idle' | 'recording' | 'busy' | 'failed' | 'done' => {
    if (isRecording()) return 'recording';
    if (isFailed()) return 'failed';
    if (asrBusy()) return 'busy';
    if (isDone()) return 'done';
    return 'idle';
  };
  const stageAccent = () => {
    const pal = p();
    if (isFailed()) return pal.error;
    if (isDone()) return pal.success ?? pal.primary;
    if (asrBusy()) return pal.warning ?? pal.primary;
    return pal.primary;
  };
  const statusAccent = () => {
    const pal = p();
    if (isRecording()) return pal.primary;
    if (isFailed()) return pal.error;
    if (asrBusy()) return pal.warning ?? pal.primary;
    if (isDone()) return pal.success ?? pal.primary;
    return pal.mutedForeground ?? pal.foreground;
  };
  const orbSize = () => (isDesktop() ? 92 : 96);
  const haloSize = () => (isDesktop() ? 108 : 114);
  const stageWidth = () => (isDesktop() ? 280 : 296);
  const stageHeight = () => (isDesktop() ? 160 : 168);

  const micButtonStyle = () => {
    const pal = p();
    const size = orbSize();
    const base = {
      width: size,
      height: size,
      borderRadius: size / 2,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      opacity: isDisabled() ? 0.42 : 1,
    };
    if (isRecording()) {
      return {
        ...base,
        backgroundColor: desktopColorWithAlpha(pal.primary, pal.dark ? 0.24 : 0.14),
        borderWidth: 1.5,
        borderColor: desktopColorWithAlpha(pal.primary, pal.dark ? 0.72 : 0.56),
      };
    }
    if (isFailed()) {
      return {
        ...base,
        backgroundColor: desktopColorWithAlpha(pal.error, pal.dark ? 0.18 : 0.10),
        borderWidth: 1,
        borderColor: desktopColorWithAlpha(pal.error, pal.dark ? 0.48 : 0.36),
      };
    }
    if (isDone()) {
      const ok = pal.success ?? pal.primary;
      return {
        ...base,
        backgroundColor: desktopColorWithAlpha(ok, pal.dark ? 0.16 : 0.10),
        borderWidth: 1,
        borderColor: desktopColorWithAlpha(ok, pal.dark ? 0.46 : 0.34),
      };
    }
    return {
      ...base,
      backgroundColor: isDesktop()
        ? (pal.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.88)')
        : sp().card,
      borderWidth: 1,
      borderColor: isDesktop()
        ? (pal.dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.11)')
        : (isAndroid() ? sp().androidCardBorder : sp().cardBorder),
    };
  };
  const micButtonHoverStyle = () => {
    if (!isDesktop() || isDisabled()) return undefined;
    const pal = p();
    if (isRecording()) {
      return { backgroundColor: desktopColorWithAlpha(pal.primary, pal.dark ? 0.30 : 0.20) };
    }
    if (isFailed()) {
      return { backgroundColor: desktopColorWithAlpha(pal.error, pal.dark ? 0.24 : 0.15) };
    }
    if (isDone()) {
      const ok = pal.success ?? pal.primary;
      return { backgroundColor: desktopColorWithAlpha(ok, pal.dark ? 0.22 : 0.15) };
    }
    return { backgroundColor: pal.dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.095)' };
  };
  const statusPillStyle = () => {
    const pal = p();
    const ok = pal.success ?? pal.primary;
    return {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      gap: 7,
      paddingHorizontal: isDesktop() ? 12 : 14,
      paddingVertical: isDesktop() ? 5 : 6,
      borderRadius: 999,
      backgroundColor: isRecording()
        ? desktopColorWithAlpha(pal.primary, pal.dark ? 0.16 : 0.11)
        : isFailed()
          ? desktopColorWithAlpha(pal.error, pal.dark ? 0.16 : 0.10)
          : isDone()
            ? desktopColorWithAlpha(ok, pal.dark ? 0.14 : 0.09)
            : isDesktop()
              ? desktopGlassInsetFill()
              : sp().card,
      borderWidth: 0.5,
      borderColor: isRecording()
        ? desktopColorWithAlpha(pal.primary, pal.dark ? 0.36 : 0.26)
        : isFailed()
          ? desktopColorWithAlpha(pal.error, 0.34)
          : isDone()
            ? desktopColorWithAlpha(ok, 0.32)
            : isDesktop()
              ? (pal.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)')
              : (isAndroid() ? sp().androidCardBorder : sp().cardBorder),
    };
  };
  const transcriptCardStyle = () => {
    const pal = p();
    return {
      width: '100%' as const,
      minHeight: isDesktop() ? 108 : 124,
      borderRadius: isDesktop() ? 14 : 18,
      paddingHorizontal: isDesktop() ? 16 : 18,
      paddingVertical: isDesktop() ? 14 : 16,
      backgroundColor: isDesktop() ? desktopGlassInsetFill() : sp().card,
      borderWidth: 0.5,
      borderColor: state().asrError
        ? desktopColorWithAlpha(pal.error, 0.38)
        : isRecording()
          ? desktopColorWithAlpha(pal.primary, pal.dark ? 0.38 : 0.30)
          : isDesktop()
            ? (pal.dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.08)')
            : (isAndroid() ? sp().androidCardBorder : sp().cardBorder),
      justifyContent: hasTranscript() ? ('flex-start' as const) : ('center' as const),
      alignItems: hasTranscript() ? ('stretch' as const) : ('center' as const),
    };
  };

  const content = <NavStack state={navigation} class="flex-1" style={isDesktop() ? { height: 452 } : undefined}>{() => <NavPage
    title={t('settings.voice.volcengine.asrTest')}
    headerBackVisible={false}
    headerShadowVisible={false}
    headerClass="text-foreground tint-foreground"
    headerStyle={isDesktop() ? undefined : { backgroundColor: sp().canvas }}
    fadeColor={isDesktop() ? undefined : sp().canvas}
    onBackPress={close}
    header={isDesktop() ? (
      <View class="flex-row items-center justify-between px-5 py-3.5" style={{ borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() }}>
        <View class="flex-row items-center" style={{ gap: 10 }}>
          <View style={{ width: 24, height: 24, borderRadius: 7, alignItems: 'center', justifyContent: 'center', backgroundColor: desktopColorWithAlpha(p().primary, p().dark ? 0.16 : 0.11) }}>
            <Icon name="mic" size={13} color={p().primary} />
          </View>
          <Text class="text-sm font-semibold text-foreground">{t('settings.voice.volcengine.asrTest')}</Text>
        </View>
        <Button
          testID="settings-voice-asr-close"
          accessibilityLabel={t('settings.common.actions.cancel')}
          onPress={close}
          style={desktopButtonStyle('secondary', 'sm')}
          hoverStyle={desktopButtonHoverStyle('secondary')}
          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
        >
          <Text class="text-xs font-medium text-foreground">{t('settings.common.actions.cancel')}</Text>
        </Button>
      </View>
    ) : undefined}
    headerRight={isDesktop() ? undefined : (
      <Button
        testID="settings-voice-asr-close"
        class={navigationIconActionClass('navigation')}
        onPress={close}
        accessibilityLabel={t('settings.common.actions.cancel')}
      >
        <Icon name="close" size={18} />
      </Button>
    )}>
    <Scroll class="flex-1" contentClass="items-center" contentStyle={isDesktop() ? { paddingHorizontal: 24, paddingTop: 14, paddingBottom: 18, gap: 12 } : { ...nativeDensity().pages.voiceTest, paddingTop: 8, paddingBottom: 28, gap: 16 }}>
      <Text class={isDesktop() ? 'text-xs text-muted-foreground text-center' : 'text-sm text-muted-foreground text-center'} style={{ maxWidth: 300 }}>{t('settings.voice.volcengine.testHelp')}</Text>
      <View class="items-center" style={{ gap: isDesktop() ? 10 : 12 }}>
        <View style={{ position: 'relative', width: stageWidth(), height: stageHeight(), alignItems: 'center', justifyContent: 'center' }}>
          <Image
            testID="settings-voice-asr-ring-artwork"
            accessible={false}
            src={buildDesktopDictationRingArtworkUri({
              stroke: p().foreground,
              accent: stageAccent(),
              recording: isRecording(),
              dark: p().dark,
              state: stageState(),
            })}
            style={{ position: 'absolute', width: stageWidth(), height: stageHeight(), pointerEvents: 'none' }}
          />
          <View
            accessible={false}
            style={{
              position: 'absolute',
              width: haloSize(),
              height: haloSize(),
              borderRadius: haloSize() / 2,
              pointerEvents: 'none',
              backgroundColor: isRecording()
                ? desktopColorWithAlpha(p().primary, p().dark ? 0.14 : 0.10)
                : isFailed()
                  ? desktopColorWithAlpha(p().error, 0.10)
                  : isDone()
                    ? desktopColorWithAlpha(p().success ?? p().primary, p().dark ? 0.11 : 0.08)
                    : desktopColorWithAlpha(p().primary, p().dark ? 0.05 : 0.04),
              borderWidth: isRecording() ? 1 : 0.5,
              borderColor: isRecording()
                ? desktopColorWithAlpha(p().primary, p().dark ? 0.42 : 0.30)
                : isFailed()
                  ? desktopColorWithAlpha(p().error, 0.32)
                  : isDone()
                    ? desktopColorWithAlpha(p().success ?? p().primary, 0.32)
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
            activeStyle={isDisabled() ? undefined : isDesktop() ? DESKTOP_BUTTON_ACTIVE_STYLE : { transform: [{ scale: 0.94 }], opacity: 0.84 }}
          >
            <Icon
              name={asrBusy() || isFailed() ? 'refresh' : isRecording() ? 'stop' : 'mic'}
              size={isRecording() ? (isDesktop() ? 34 : 36) : (isDesktop() ? 38 : 40)}
              color={isRecording() ? p().primary : isFailed() ? p().error : isDone() ? (p().success ?? p().primary) : p().foreground}
            />
          </Button>
        </View>
        <View style={statusPillStyle()}>
          <View style={{ width: isDesktop() ? 6 : 7, height: isDesktop() ? 6 : 7, borderRadius: 4, backgroundColor: statusAccent() }} />
          <Text
            class={isDesktop() ? 'text-xs font-medium' : 'text-sm font-medium'}
            style={{
              color: isRecording()
                ? p().primary
                : isFailed()
                  ? p().error
                  : isDone()
                    ? (p().success ?? p().primary)
                    : p().foreground,
            }}
          >
            {t(voiceTestAsrAction(state()))}
          </Text>
        </View>
      </View>
      <NativeToast testID="settings-voice-asr-unsupported" message={isUnsupported() ? { kind: 'info', title: t('settings.voice.volcengine.asrTest'), description: t('common.unavailable') } : null} />
      <View style={transcriptCardStyle()}>
        <If when={isSilence()}>
          <Text testID="settings-voice-asr-silence" class={isDesktop() ? 'text-xs text-muted-foreground text-center' : 'text-sm text-muted-foreground text-center'}>{t('settings.voice.volcengine.silence')}</Text>
        </If>
        <If when={hasTranscript()}>
          <TextView testID="settings-voice-asr-transcript" class="w-full text-foreground" classes={{ paragraph: 'text-base text-foreground' }} document={voiceTestTranscriptDocument(state().partial || state().transcript)} selectable links="report" />
        </If>
        <If when={!!state().asrError}>
          <Text testID="settings-voice-asr-dialog-error" class={isDesktop() ? 'text-xs text-destructive text-center' : 'text-sm text-destructive text-center'}>{props.error()}</Text>
        </If>
        <If when={!hasTranscript() && !isSilence() && !state().asrError}>
          <View accessible={false} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: isDesktop() ? 5 : 6, height: 28 }}>
            {WAVEFORM_PLACEHOLDER_BARS.map(barH => (
              <View
                style={{
                  width: 3,
                  height: barH,
                  borderRadius: 2,
                  backgroundColor: isRecording()
                    ? desktopColorWithAlpha(p().primary, p().dark ? 0.60 : 0.48)
                    : p().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.14)',
                }}
              />
            ))}
          </View>
        </If>
      </View>
    </Scroll>
  </NavPage>}</NavStack>;
  return isAndroid() || isDesktop()
    ? <NativeSheet testID="settings-voice-asr-dialog" open detents={isDesktop() ? [.58] : [.74, 1]} popupStyle={settingsCanvasStyle()} closeOnEscape closeOnBackdropPress closeOnSwipe onOpenChange={event => { if (!event.open) close(); }}>{content}</NativeSheet>
    : <Dialog testID="settings-voice-asr-dialog" open presentation="formSheet" detents={[{ fraction: 0.74 }, 'large']} defaultDetent={{ fraction: 0.74 }} grabber class="flex-1" style={settingsCanvasStyle()} closeOnEscape closeOnBackdropPress closeOnSwipe onOpenChange={event => { if (!event.open) close(); }}>{content}</Dialog>;
}
