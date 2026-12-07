import { cleanup, computed, effect, host, lifecycle, platform, reduceMotion, signal, Text, untracked, View, token, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button, Menu, MenuButton, MenuItem } from 'nsh/base';
import { native } from './runtime';
import { app, captureHostRequest } from './state';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import type { PageOperation } from './page-operations';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { createSpeechController, retrySpeechSettingsRead, type SpeechSettings, type SpeechState, type SpeechIntent, type SpeechPassage } from './speech-core';
import { desktopGlassHoverFill, desktopGlassPopoverStyle } from './desktop-theme';

let owners = 0;
// The last settings a native prepare confirmed for a Host lease. A newly opened Chat presents its speech
// entries from them on the first frame; its own prepare still binds the native owner and revalidates.
let knownSettings: { scope: RuntimeScope; settings: SpeechSettings } | undefined;
/** The Host reported changed voice settings: the next owner waits for its own prepare again. */
export const invalidateNativeSpeechSettings = () => { knownSettings = undefined; };
export type NativeSpeech = ReturnType<typeof createNativeSpeech>;
/** Create inside Chat's lifecycle scope; pass the same owner to every action row. */
export function createNativeSpeech(input: { current: () => boolean; preferredModel?: () => { providerID?: string; modelID?: string }; operation?: () => PageOperation | null; onError?: (key: 'voice.status.error' | 'chat.messageBody.tts.failed') => void }) {
  const initialRequest = captureHostRequest(), initialScope = untracked(() => app.runtimeScope());
  const raw = signal<SpeechState>({ status: 'unloaded' });
  let scope: RuntimeScope | null = null;
  // Only an owner that may prepare presents known settings, so a remote or stale page keeps none.
  // Unchanged states keep their identity for menu snapshots.
  const state = computed<SpeechState>(() => {
    const value = raw(), known = knownSettings;
    if (value.settings || !known || !scope || !sameRuntimeScope(known.scope, scope) || !input.current()) return value;
    return { ...value, settings: known.settings };
  });
  const passage = signal<SpeechPassage | null>(null), following = signal(true);
  const target = computed(() => ['loading', 'playing'].includes(state().status) ? state().messageID : undefined);
  const listeners = new Set<(intent: SpeechIntent) => void>();
  let controller: ReturnType<typeof createSpeechController> | undefined, assigned: PageOperation | null | undefined, disposed = false;
  function replace(operation?: PageOperation | null) {
    const previous = controller; controller = undefined; assigned = operation;
    if (previous) void previous.dispose().catch(() => {});
    passage.set(null);
    const admitted = !disposed && (!input.operation || operation?.current() === true);
    scope = admitted ? (input.operation ? operation?.scope ?? null : initialScope) : null;
    const ownerScope = scope;
    raw.set({ status: 'unloaded' });
    if (!admitted) return;
    const current = () => !disposed && controller === next && input.current() && (!input.operation || assigned === operation && operation?.current() === true);
    const request = operation?.request ?? initialRequest;
    const next = createSpeechController({
    owner: `speech-${Date.now()}-${++owners}`, current, call: async (name, body) => {
      if (!['speech.release', 'speech.stop'].includes(name) && !current()) throw new Error('speech_operation_stale');
      if (name === 'speech.prepare') return retrySpeechSettingsRead(() => native(name, body), () => current() && lifecycle() === 'active');
      if (name === 'speech.segment') return native(name, body, { timeout: 0 });
      return native(name, body);
    }, changed: value => {
      if (controller !== next || disposed) return;
      if (value.settings && ownerScope) knownSettings = { scope: ownerScope, settings: value.settings };
      raw.set(value);
      if (current() && lifecycle() === 'active' && value.status === 'error') {
        input.onError?.(value.settings ? 'chat.messageBody.tts.failed' : 'voice.status.error');
      }
    },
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
  const subscriptions = ['speech.playing', 'speech.subtitle', 'speech.position', 'speech.invalidated'].map(name => host.on(name, payload => controller?.event(name, payload)));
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
    subscribeIntent(listener: (intent: SpeechIntent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** No network, subscriptions or lifecycle ownership in a message row. */
export function NativeSpeechAction(props: { speech: NativeSpeech; messageID: string; text: string; color?: string; file?: boolean; current?: () => boolean }) {
  const own = () => props.speech.state().messageID === props.messageID;
  const active = () => own() && ['loading', 'playing'].includes(props.speech.state().status);
  const visible = () => props.speech.state().settings?.visible && !!props.text.trim();
  const label = () => props.file ? t(active() ? 'filesView.tts.stopSpeaking' : 'filesView.tts.readAloud') : t(active() ? 'chat.messageBody.tts.stopSpeaking' : 'chat.messageBody.tts.readAloud');
  const testID = () => `speech-${props.messageID}`;
  const triggerClass = 'h-6 w-6 items-center justify-center rounded-lg active:bg-accent';
  const triggerStyle = { overflow: 'visible' } as const;
  const icon = () => <NativeVoiceActivityIcon kind="speaker" active={active()} size={platform.os === 'android' && !props.file ? 14 : 16} color={props.color} />;
  const menu = computed(() => {
    if (!visible() || active() || props.current?.() === false) return [];
    const { speech, messageID, text } = props;
    const controller = speech.capture();
    return controller?.canResume(messageID, text) ? [{ controller, messageID, text, state: speech.state() }] : [];
  });
  const targetCurrent = (messageID: string, text: string) => props.current?.() !== false && messageID === props.messageID && text === props.text;
  async function press() {
    const captured = props.speech.capture();
    if (!captured || props.current?.() === false) return;
    const { messageID, text } = props;
    if (active()) { await captured.stop(); return; }
    if (captured.canResume(messageID, text)) return;
    await captured.play(messageID, text, false, 'manual', props.current ? () => targetCurrent(messageID, text) : undefined);
  }
  return <If when={visible()}><View class="flex-row items-center gap-1">
    <If when={menu().length === 0}>
      <Button testID={testID()} class={triggerClass} style={triggerStyle} hitSlop={10} accessibilityLabel={label()}
        onPress={() => { void press().catch(() => {}); }}>{icon()}</Button>
    </If>
    <Each of={menu()}>{entry => {
      const selected = entry();
      const items = () => [
        { id: 'resume', label: t('chat.messageBody.tts.resume'), icon: 'play' },
        { id: 'restart', label: t('chat.messageBody.tts.restart'), icon: 'arrow.counterclockwise' },
      ];
      function select(id: string) {
        const { controller, messageID, text, state } = selected;
        if ((id !== 'resume' && id !== 'restart') || props.speech.capture() !== controller || props.speech.state() !== state || active() ||
            !targetCurrent(messageID, text) || !controller.canResume(messageID, text)) return;
        void controller.play(messageID, text, id === 'restart', 'manual', props.current ? () => targetCurrent(messageID, text) : undefined).catch(() => {});
      }
      if (platform.os === 'ios' || platform.os === 'android') return <MenuButton testID={testID()} class={triggerClass} style={triggerStyle} accessibilityLabel={label()}
        items={items()} onSelect={({ id }) => select(id)}>{icon()}</MenuButton>;
      return <Menu
        placement="top"
        align="end"
        offset={6}
        popupClass={platform.desktop ? 'min-w-40 p-1' : 'min-w-40 rounded-xl border border-border bg-card p-1 shadow-md android:shadow-none'}
        popupStyle={platform.desktop ? desktopGlassPopoverStyle(12) : undefined}
        trigger={<View testID={testID()} role="button" focusable class={triggerClass} style={triggerStyle} hitSlop={10} accessibilityLabel={label()}>{icon()}</View>}>
        <Each of={items()} key={item => item.id}>{item => <MenuItem
          class={platform.desktop ? 'min-h-8 justify-center rounded-lg px-2.5' : 'min-h-11 justify-center rounded-lg px-3 hover:bg-accent active:bg-accent'}
          hoverStyle={platform.desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
          onSelect={() => select(item().id)}>
          <Text class={platform.desktop ? 'text-xs text-card-foreground' : 'text-sm text-card-foreground'}>{item().label}</Text>
        </MenuItem>}</Each>
      </Menu>;
    }}</Each>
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
