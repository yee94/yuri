import { cleanup, computed, effect, host, lifecycle, platform, reduceMotion, signal, Text, untracked, View, token, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button, Menu, MenuButton, MenuItem } from 'nsh/base';
import { native } from './runtime';
import { app, captureHostRequest } from './state';
import type { PageOperation } from './page-operations';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { createSpeechController, retrySpeechSettingsRead, type SpeechSettings, type SpeechState, type SpeechIntent, type SpeechPassage } from './speech-core';
import { observeNativeVoiceSettings } from './voice-settings';
import { desktopGlassHoverFill, desktopGlassPopoverStyle } from './desktop-theme';

let owners = 0;
export type NativeSpeech = {
  state: () => SpeechState;
  passage: () => SpeechPassage | null;
  following: ReturnType<typeof signal<boolean>>;
  target: () => string | undefined;
  dispose: () => Promise<void>;
  prepared: () => boolean;
  capture: () => {
    play: (...a: Parameters<ReturnType<typeof createSpeechController>['play']>) => Promise<ReturnType<ReturnType<typeof createSpeechController>['play']> extends Promise<infer R> ? R : never>;
    stop: (...a: Parameters<ReturnType<typeof createSpeechController>['stop']>) => Promise<void>;
    togglePlayPause?: () => Promise<void>;
    canResume: (id: string, text: string) => boolean;
  } | undefined;
  play: (...a: Parameters<ReturnType<typeof createSpeechController>['play']>) => ReturnType<ReturnType<typeof createSpeechController>['play']>;
  stop: (...a: Parameters<ReturnType<typeof createSpeechController>['stop']>) => Promise<void>;
  awake: (enabled: boolean) => Promise<boolean>;
  subscribeIntent: (fn: (intent: SpeechIntent) => void) => () => void;
};
export type NativeSpeechErrorKey = 'chat.messageBody.tts.failed' | 'chat.messageBody.tts.notConfigured';
const speechVisible = () => (platform.os === 'macos' || platform.os === 'windows') ? lifecycle() !== 'background' : lifecycle() === 'active';

export function isSpeechNotConfiguredError(cause: unknown): boolean {
  const raw = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  const lower = raw.trim().toLowerCase();
  if (!lower) return false;
  return (
    lower === 'speech_not_configured' ||
    lower.includes('api key') ||
    lower.includes('not configured') ||
    lower.includes('server url') ||
    lower.includes('select a server speech provider')
  );
}

/** Create inside Chat's lifecycle scope; pass the same owner to every action row. */
export function createNativeSpeech(input: { current: () => boolean; preferredModel?: () => { providerID?: string; modelID?: string }; operation?: () => PageOperation | null; settings?: () => SpeechSettings | undefined; onError?: (key: NativeSpeechErrorKey) => void }) {
  const initialRequest = captureHostRequest();
  const scope = () => input.current() ? (input.operation ? input.operation()?.scope : app.runtimeScope()) : null;
  const observedVoice = input.settings ? undefined : observeNativeVoiceSettings(scope);
  const publicSettings = input.settings ?? (() => observedVoice?.()?.playback);
  const raw = signal<SpeechState>({ status: 'unloaded' }), passage = signal<SpeechPassage | null>(null), following = signal(true);
  const state = computed<SpeechState>(() => { const v = raw(), s = input.current() ? v.settings ?? publicSettings() : undefined; return s === v.settings ? v : { ...v, settings: s }; });
  const target = computed(() => ['loading', 'playing'].includes(state().status) ? state().messageID : undefined);
  const listeners = new Set<(intent: SpeechIntent) => void>();
  let controller: ReturnType<typeof createSpeechController> | undefined, assigned: PageOperation | null | undefined, disposed = false;

  function replace(operation?: PageOperation | null) {
    const prev = controller; controller = undefined; assigned = operation;
    if (prev) void prev.dispose().catch(() => {});
    passage.set(null); raw.set({ status: 'unloaded' });
    if (disposed || (input.operation && operation?.current() !== true)) return;
    const current = () => !disposed && controller === next && input.current() && (!input.operation || (assigned === operation && operation?.current() === true));
    const request = operation?.request ?? initialRequest;
    const next = createSpeechController({
      owner: `speech-${Date.now()}-${++owners}`, current,
      call: async (name, body) => {
        if (!['speech.release', 'speech.stop'].includes(name) && !current()) throw new Error('speech_operation_stale');
        if (name !== 'speech.prepare' && name !== 'speech.segment') return native(name, body);
        const payload = operation?.scope && (platform.os === 'macos' || platform.os === 'windows') ? { ...body, expectedHost: operation.scope } : body;
        if (name === 'speech.prepare') return retrySpeechSettingsRead(() => native(name, payload), () => current() && speechVisible());
        return native(name, payload, { timeout: 0 });
      },
      changed: v => { if (controller === next && !disposed) raw.set(v); },
      playbackFailed: (src, failure) => {
        if (src === 'manual' && current() && speechVisible()) {
          const notConfigured = observedVoice?.()?.playbackConfigured === false || isSpeechNotConfiguredError(failure);
          input.onError?.(notConfigured ? 'chat.messageBody.tts.notConfigured' : 'chat.messageBody.tts.failed');
        }
      },
      passage: v => { if (controller === next && !disposed) passage.set(v); },
      summarize: async text => {
        const pref = input.preferredModel?.();
        const r = await request('/api/small-model/generate', 'POST', {
          prompt: text, system: 'Summarize the assistant reply for text-to-speech listening. Reply with 2-4 sentences of plain spoken prose in the same language as the reply. No markdown, no lists, no code — mention code changes briefly in words instead.',
          ...(pref?.providerID ? { preferredProviderID: pref.providerID } : {}), ...(pref?.modelID ? { preferredModelID: pref.modelID } : {}),
        }) as { text?: unknown };
        return typeof r?.text === 'string' ? r.text : null;
      },
    });
    controller = next;
    next.subscribeIntent(intent => { if (intent.kind === 'play') following.set(true); listeners.forEach(fn => fn(intent)); });
  }
  if (!input.operation) replace();
  effect(() => { if (input.operation) { const op = input.operation(); untracked(() => { if (assigned !== op) replace(op); }); } });
  const subs = ['speech.playing', 'speech.subtitle', 'speech.position', 'speech.invalidated'].map(n => host.on(n, p => controller?.event(n, p)));
  effect(() => { const active = speechVisible() && input.current(), st = raw().status; untracked(() => { if (!active && ['loading-settings', 'loading', 'playing'].includes(st)) void controller?.stop('lifecycle').catch(() => {}); }); });
  const dispose = async () => { disposed = true; subs.forEach(off => off()); const prev = controller; controller = undefined; await prev?.dispose(); listeners.clear(); };
  cleanup(() => { void dispose().catch(() => {}); });
  return {
    state, passage, following, target, dispose, prepared: () => !!raw().settings, capture: () => controller,
    play: (...a: Parameters<ReturnType<typeof createSpeechController>['play']>) => controller?.play(...a) ?? Promise.resolve('cancelled' as const),
    stop: (...a: Parameters<ReturnType<typeof createSpeechController>['stop']>) => controller?.stop(...a) ?? Promise.resolve(),
    awake: (enabled: boolean) => controller?.awake(enabled) ?? Promise.resolve(false),
    subscribeIntent: (fn: (intent: SpeechIntent) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

const speechProviderLabel = (provider?: string) =>
  provider === 'browser'
    ? t('settings.voice.page.provider.browser')
    : provider === 'openai'
      ? 'OpenAI'
      : provider === 'openai-compatible'
        ? t('settings.voice.page.provider.custom')
        : provider === 'volcengine'
          ? t('settings.voice.volcengine.name')
          : provider === 'local'
            ? t('settings.voice.page.provider.local')
            : t('settings.voice.page.provider.say');

/** No network, subscriptions or lifecycle ownership in a message row. */
export function NativeSpeechAction(props: { speech: NativeSpeech; messageID: string; text: string; color?: string; file?: boolean; buttonClass?: string; iconSize?: number; current?: () => boolean }) {
  const status = () => props.speech.state().status;
  const active = () => props.speech.state().messageID === props.messageID && ['loading', 'playing', 'paused', 'buffering'].includes(status());
  const animated = () => props.speech.state().messageID === props.messageID && ['loading', 'playing', 'buffering'].includes(status());
  const visible = () => props.speech.state().settings?.visible && !!props.text.trim();
  const label = () => t(props.file ? (active() ? 'filesView.tts.stopSpeaking' : 'filesView.tts.readAloud') : (active() ? 'chat.messageBody.tts.stopSpeaking' : 'chat.messageBody.tts.readAloud'));
  const desktopTooltip = () => {
    if (!platform.desktop) return undefined;
    if (active() || props.file) return label();
    return t('chat.messageBody.tts.readAloudWithProvider', { provider: speechProviderLabel(props.speech.state().settings?.provider) });
  };
  const testID = () => `speech-${props.messageID}`, cls = () => props.buttonClass ?? 'h-6 w-6 items-center justify-center rounded-lg active:bg-accent', hitSlop = () => (props.buttonClass ? undefined : 10), sty = { overflow: 'visible' } as const;
  const desktopHover = () => platform.desktop && !active() ? { backgroundColor: desktopGlassHoverFill() } : undefined;
  const icon = () => <NativeVoiceActivityIcon kind="speaker" active={animated()} visible={props.current?.() !== false} size={props.iconSize ?? (platform.os === 'android' && !props.file ? 14 : 16)} color={props.color} />;
  const menu = computed(() => { const c = !visible() || active() || props.current?.() === false ? undefined : props.speech.capture(); return c?.canResume(props.messageID, props.text) ? [{ controller: c, messageID: props.messageID, text: props.text, state: props.speech.state() }] : []; });
  const targetCurrent = (id: string, text: string) => props.current?.() !== false && id === props.messageID && text === props.text;
  const press = async () => {
    const c = props.speech.capture() as (NonNullable<ReturnType<NativeSpeech['capture']>> & {
      persistInPlayer?: boolean;
      resume?: () => Promise<void>;
    }) | undefined;
    if (!c || props.current?.() === false) return;
    if (active()) {
      // For the global media player, all pause/resume/close controls live in the player pill;
      // tapping the active speaker icon never dismisses the player, and only resumes if paused.
      if (c.persistInPlayer) {
        if (status() === 'paused') await c.resume?.();
        return;
      }
      await c.stop();
      return;
    }
    if (c.canResume(props.messageID, props.text)) return;
    const { messageID, text } = props;
    await c.play(messageID, text, false, 'manual', props.current ? () => targetCurrent(messageID, text) : undefined);
  };
  return <If when={visible()}><View class="flex-row shrink-0 items-center">
    <If when={menu().length === 0}><Button testID={testID()} class={cls()} style={sty} hoverStyle={desktopHover()} hitSlop={hitSlop()} tooltip={desktopTooltip()} accessibilityLabel={label()} onPress={() => { void press().catch(() => {}); }}>{icon()}</Button></If>
    <Each of={menu()}>{entry => {
      const selected = entry(), items = () => [{ id: 'resume', label: t('chat.messageBody.tts.resume'), icon: 'play', sprite: 'play' as const }, { id: 'restart', label: t('chat.messageBody.tts.restart'), icon: 'arrow.counterclockwise', sprite: 'restart' as const }];
      const select = (id: string) => {
        const { controller: c, messageID, text, state } = selected;
        if ((id !== 'resume' && id !== 'restart') || props.speech.capture() !== c || props.speech.state() !== state || active() || !targetCurrent(messageID, text) || !c.canResume(messageID, text)) return;
        void c.play(messageID, text, id === 'restart', 'manual', props.current ? () => targetCurrent(messageID, text) : undefined).catch(() => {});
      };
      return platform.os === 'ios' || platform.os === 'android'
        ? <MenuButton testID={testID()} class={cls()} style={sty} accessibilityLabel={label()} items={items()} onSelect={({ id }) => select(id)}>{icon()}</MenuButton>
        : <Menu placement="top" align="end" offset={6} popupClass={platform.desktop ? 'min-w-40 p-1' : 'min-w-40 rounded-xl border border-border bg-card p-1 shadow-md android:shadow-none'} popupStyle={platform.desktop ? desktopGlassPopoverStyle(12) : undefined} trigger={<View testID={testID()} role="button" focusable class={cls()} style={sty} hoverStyle={desktopHover()} hitSlop={hitSlop()} tooltip={desktopTooltip()} accessibilityLabel={label()}>{icon()}</View>}>
            <Each of={items()} key={i => i.id}>{item => <MenuItem class={platform.desktop ? 'min-h-8 flex-row items-center gap-2 rounded-lg px-2.5' : 'min-h-11 justify-center rounded-lg px-3 hover:bg-accent active:bg-accent'} hoverStyle={platform.desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined} onSelect={() => select(item().id)}><If when={platform.desktop}><Icon name={item().sprite} size={14} color={token('card-foreground')} /></If><Text class={platform.desktop ? 'text-xs text-card-foreground' : 'text-sm text-card-foreground'}>{item().label}</Text></MenuItem>}</Each>
          </Menu>;
    }}</Each>
  </View></If>;
}

export const NativeSpeechFollowButton = (props: { speech: NativeSpeech; resume: () => void }) =>
  <Button testID="speech-follow" class="size-8 rounded-full items-center justify-center bg-secondary" style={{ backgroundColor: props.speech.following() ? token('voice-active-fill') : undefined }} hitSlop={8} accessibilityLabel={t('chat.messageBody.tts.follow')} selected={props.speech.following()} onPress={() => { if (props.speech.following()) props.speech.following.set(false); else props.resume(); }}><Icon name="target" size={18} color={props.speech.following() ? token('primary-foreground') : undefined} /></Button>;

/** One viewport adjusts for an audible passage, with the native scroll offset as its baseline. */
export function createNativeSpeechFollow(input: { speech: NativeSpeech; viewport: () => Pick<ScrollRef, 'measure' | 'scrollTo'> | null | undefined; current: () => boolean; owns: (messageID: string) => boolean; bottomInset?: () => number; reveal?: (messageID: string) => void }) {
  const anchor = signal<{ view: ViewRef; passage: SpeechPassage } | null>(null), touching = signal(false);
  let offset = 0, maximum = Infinity, scrollRevision = 0, request = 0;
  const ownsCurrent = () => { const id = input.speech.target(); return id !== undefined && input.owns(id); };
  effect(() => { input.speech.target(); untracked(() => anchor.set(null)); });
  effect(() => {
    const marker = anchor(), vp = input.viewport(), p = input.speech.passage(), ticket = ++request, rev = scrollRevision;
    if (!input.current() || !ownsCurrent() || !input.speech.following() || touching() || !marker || !vp || marker.passage !== p) return;
    const animated = !reduceMotion(), inset = input.bottomInset?.() ?? 0;
    void Promise.all([vp.measure(), marker.view.measure()]).then(([bounds, loc]) => {
      if (ticket !== request || rev !== scrollRevision || !input.current() || !bounds || !loc) return;
      const h = bounds.bounds.size.height - inset; if (h <= 0) return;
      const top = loc.pagePosition.y - bounds.pagePosition.y;
      if (top >= h * .2 && top <= h * .8) return;
      const next = Math.min(maximum, Math.max(0, offset + top - h * .5));
      if (Math.abs(next - offset) > 1) vp.scrollTo({ y: next, animated });
    }).catch(() => {});
  });
  cleanup(() => { request++; });
  return {
    visible: () => ownsCurrent() && !!anchor(),
    anchor: (view: ViewRef, value: SpeechPassage) => anchor.set({ view, passage: value }),
    resume() {
      input.speech.following.set(true);
      const id = input.speech.target(), marker = anchor();
      if (!id || !input.reveal || !ownsCurrent() || !input.current() || !marker) return;
      void marker.view.measure().then(loc => { if (!loc && anchor() === marker && input.current() && input.speech.target() === id && input.speech.following() && !touching()) input.reveal?.(id); }).catch(() => {});
    },
    onScroll: (e: Pick<ScrollEvent, 'offset' | 'contentSize' | 'size'>) => { offset = e.offset.y; maximum = Math.max(0, e.contentSize.height - e.size.height); scrollRevision++; },
    onTouchStart: () => touching.set(true), onTouchEnd: () => touching.set(false),
    pause: () => { if (ownsCurrent()) input.speech.following.set(false); },
  };
}
