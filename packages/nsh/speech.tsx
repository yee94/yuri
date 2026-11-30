import { cleanup, computed, effect, host, lifecycle, reduceMotion, signal, untracked, Text, View, token, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button, AlertDialog } from 'nsh/base';
import { native } from './runtime';
import { captureHostRequest } from './state';
import type { PageOperation } from './page-operations';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { createSpeechController, type SpeechState, type SpeechIntent, type SpeechPassage } from './speech-core';

let owners = 0;
export type NativeSpeech = ReturnType<typeof createNativeSpeech>;
/** Create inside Chat's lifecycle scope; pass the same owner to every action row. */
export function createNativeSpeech(input: { current: () => boolean; preferredModel?: () => { providerID?: string; modelID?: string }; operation?: () => PageOperation | null }) {
  const initialRequest = captureHostRequest();
  const state = signal<SpeechState>({ status: 'unloaded' });
  const passage = signal<SpeechPassage | null>(null), following = signal(true);
  const target = computed(() => ['loading', 'playing'].includes(state().status) ? state().messageID : undefined);
  const listeners = new Set<(intent: SpeechIntent) => void>();
  let controller: ReturnType<typeof createSpeechController> | undefined, assigned: PageOperation | null | undefined, disposed = false;
  function replace(operation?: PageOperation | null) {
    const previous = controller; controller = undefined; assigned = operation;
    if (previous) void previous.dispose().catch(() => {});
    passage.set(null);
    state.set({ status: 'unloaded' });
    if (disposed || input.operation && !operation?.current()) return;
    const current = () => !disposed && controller === next && input.current() && (!input.operation || assigned === operation && operation?.current() === true);
    const request = operation?.request ?? initialRequest;
    const next = createSpeechController({
    owner: `speech-${Date.now()}-${++owners}`, current, call: async (name, body) => {
      if (!['speech.release', 'speech.stop'].includes(name) && !current()) throw new Error('speech_operation_stale');
      return native(name, body);
    }, changed: value => { if (controller === next && !disposed) state.set(value); },
    passage: value => { if (controller === next && !disposed) passage.set(value); },
    summarize: async text => {
      const preferred = input.preferredModel?.();
      const result = await request('/api/small-model/generate', 'POST', {
        prompt: text,
        system: 'Summarize the assistant reply for text-to-speech listening. Reply with 2-4 sentences of plain spoken prose in the same language as the reply. No markdown, no lists, no code — mention code changes briefly in words instead.',
        ...(preferred?.providerID ? { preferredProviderID: preferred.providerID } : {}),
        ...(preferred?.modelID ? { preferredModelID: preferred.modelID } : {}),
      }) as { text?: unknown };
      return typeof result?.text === 'string' ? result.text : null;
    },
    });
    controller = next;
    next.subscribeIntent(intent => {
      if (intent.kind === 'play') following.set(true);
      listeners.forEach(listener => listener(intent));
    });
  }
  if (!input.operation) replace();
  effect(() => { if (input.operation) { const operation = input.operation(); untracked(() => { if (assigned !== operation) replace(operation); }); } });
  const subscriptions = ['speech.playing', 'speech.invalidated'].map(name => host.on(name, payload => controller?.event(name, payload)));
  let wasActive = false;
  effect(() => {
    const active = lifecycle() === 'active' && input.current(), status = state().status;
    const entered = active && !wasActive; wasActive = active;
    untracked(() => {
      if (active && (entered || status === 'unloaded')) void controller?.prepare();
      else if (!active && ['loading-settings', 'loading', 'playing'].includes(status)) void controller?.stop('lifecycle').catch(() => {});
    });
  });
  const dispose = async () => { disposed = true; subscriptions.forEach(off => off()); const previous = controller; controller = undefined; await previous?.dispose(); listeners.clear(); };
  cleanup(() => { void dispose().catch(() => {}); });
  return { state, passage, following, target, dispose, capture: () => controller, prepare: () => controller?.prepare() ?? Promise.resolve(),
    play: (...args: Parameters<ReturnType<typeof createSpeechController>['play']>) => controller?.play(...args) ?? Promise.resolve('cancelled' as const),
    stop: (...args: Parameters<ReturnType<typeof createSpeechController>['stop']>) => controller?.stop(...args) ?? Promise.resolve(),
    awake: (enabled: boolean) => controller?.awake(enabled) ?? Promise.resolve(false),
    canResume: (id: string, text: string) => controller?.canResume(id, text) ?? false,
    subscribeIntent(listener: (intent: SpeechIntent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** No network, subscriptions or lifecycle ownership in a message row. */
export function NativeSpeechAction(props: { speech: NativeSpeech; messageID: string; text: string; color?: string; file?: boolean; current?: () => boolean }) {
  const own = () => props.speech.state().messageID === props.messageID;
  const active = () => own() && ['loading', 'playing'].includes(props.speech.state().status);
  const failed = () => own() && props.speech.state().status === 'error';
  const resume = () => props.speech.canResume(props.messageID, props.text);
  async function press() {
    const captured = props.speech.capture();
    if (!captured || props.current?.() === false) return;
    const { messageID, text } = props;
    if (active()) { await captured.stop(); return; }
    const current = () => props.current?.() !== false && messageID === props.messageID && text === props.text;
    const targetCurrent = props.current ? current : undefined;
    if (!resume()) { await captured.play(messageID, text, false, 'manual', targetCurrent); return; }
    const result = await AlertDialog.show({ title: t('chat.messageBody.tts.readAloud'), actions: [
      { id: 'resume', label: t('chat.messageBody.tts.resume') },
      { id: 'restart', label: t('chat.messageBody.tts.restart') },
      { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
    ] });
    if (current() && (result.action === 'resume' || result.action === 'restart')) {
      await captured.play(messageID, text, result.action === 'restart', 'manual', targetCurrent);
    }
  }
  return <If when={props.speech.state().settings?.visible && !!props.text.trim()}><View class="flex-row items-center gap-1">
    <Button testID={`speech-${props.messageID}`} class="h-6 w-6 items-center justify-center rounded-lg active:bg-accent" style={{ overflow: 'visible' }} hitSlop={10}
      accessibilityLabel={props.file ? t(active() ? 'filesView.tts.stopSpeaking' : 'filesView.tts.readAloud') : t(active() ? 'chat.messageBody.tts.stopSpeaking' : 'chat.messageBody.tts.readAloud')}
      onPress={() => { void press().catch(() => {}); }}>
      <NativeVoiceActivityIcon kind="speaker" active={active()} size={16} color={props.color} />
    </Button>
    <If when={failed()}><Text testID={`speech-error-${props.messageID}`} class="text-xs text-destructive">{t('chat.messageBody.tts.failed')}</Text></If>
  </View></If>;
}

export function NativeSpeechFollowButton(props: { speech: NativeSpeech; resume: () => void }) {
  return <Button testID="speech-follow" class="size-8 rounded-full items-center justify-center bg-secondary"
    style={{ backgroundColor: props.speech.following() ? token('voice-active-fill') : undefined }} hitSlop={8}
    accessibilityLabel={t('chat.messageBody.tts.follow')} selected={props.speech.following()}
    onPress={() => { if (props.speech.following()) props.speech.following.set(false); else props.resume(); }}>
    <Icon name="target" size={18} color={props.speech.following() ? token('primary-foreground') : undefined} />
  </Button>;
}

/** One viewport adjusts for an audible passage, with the native scroll offset as its baseline. */
export function createNativeSpeechFollow(input: {
  speech: NativeSpeech;
  viewport: () => Pick<ScrollRef, 'measure' | 'scrollTo'> | null | undefined;
  current: () => boolean;
  owns: (messageID: string) => boolean;
  bottomInset?: () => number;
  reveal?: (messageID: string) => void;
}) {
  const anchor = signal<{ view: ViewRef; passage: SpeechPassage } | null>(null), touching = signal(false);
  let offset = 0, maximum = Infinity, scrollRevision = 0, request = 0;
  const ownsCurrent = () => { const id = input.speech.target(); return id !== undefined && input.owns(id); };
  effect(() => {
    input.speech.target();
    untracked(() => anchor.set(null));
  });
  effect(() => {
    const marker = anchor(), viewport = input.viewport(), passage = input.speech.passage();
    const ticket = ++request, revision = scrollRevision;
    if (!input.current() || !ownsCurrent() || !input.speech.following() || touching() || !marker || !viewport || marker.passage !== passage) return;
    const animated = !reduceMotion(), bottomInset = input.bottomInset?.() ?? 0;
    void Promise.all([viewport.measure(), marker.view.measure()]).then(([bounds, location]) => {
      if (ticket !== request || revision !== scrollRevision || !input.current() || !bounds || !location) return;
      const height = bounds.bounds.size.height - bottomInset;
      if (height <= 0) return;
      const top = location.pagePosition.y - bounds.pagePosition.y;
      if (top >= height * .2 && top <= height * .8) return;
      const next = Math.min(maximum, Math.max(0, offset + top - height * .5));
      if (Math.abs(next - offset) > 1) viewport.scrollTo({ y: next, animated });
    }).catch(() => {});
  });
  cleanup(() => { request++; });
  return {
    visible: () => ownsCurrent() && !!anchor(),
    anchor: (view: ViewRef, value: SpeechPassage) => anchor.set({ view, passage: value }),
    resume() {
      input.speech.following.set(true);
      const id = input.speech.target(), marker = anchor();
      if (!id || !input.reveal || !ownsCurrent() || !input.current()) return;
      const reveal = () => {
        if (anchor() === marker && input.current() && input.speech.target() === id && input.speech.following() && !touching()) input.reveal?.(id);
      };
      if (marker) void marker.view.measure().then(location => { if (!location) reveal(); }).catch(() => {});
    },
    onScroll(event: Pick<ScrollEvent, 'offset' | 'contentSize' | 'size'>) { offset = event.offset.y; maximum = Math.max(0, event.contentSize.height - event.size.height); scrollRevision++; },
    onTouchStart: () => touching.set(true),
    onTouchEnd: () => touching.set(false),
    pause() { if (ownsCurrent()) input.speech.following.set(false); },
  };
}

/** Mount once beside the transcript so a failed settings read is not an invisible default. */
export function NativeSpeechSettingsError(props: { speech: NativeSpeech }) {
  return <If when={props.speech.state().failed && !props.speech.state().settings}><Button testID="speech-settings-retry" class="px-3 py-2 rounded-xl bg-secondary active:bg-accent" onPress={() => { void props.speech.prepare(); }}>
    <Text class="text-sm text-destructive">{t('chat.messageBody.tts.failed')}</Text>
  </Button></If>;
}
