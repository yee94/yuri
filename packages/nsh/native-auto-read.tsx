import { cleanup, computed, effect, lifecycle, Storage, untracked } from 'nsh';
import { createStore } from './kit/store';
import type { NativeSpeech } from './speech';
import { createNativeAutoReadController, createNativeAutoReadPreference, type NativeAutoReadPreference, type NativeAutoReadSnapshot, type NativeAutoReadState } from './native-auto-read-core';
import { nativeAutoReadBody } from './native-auto-read-reply';
import { createNativeAutoReadAwake, type NativeAutoReadAwakeState } from './native-auto-read-awake';

let preference: NativeAutoReadPreference | undefined;
/** Chat owns speech; this adapter owns only automatic admission and the shared device preference. */
export function createNativeAutoRead(input: { speech: NativeSpeech; snapshot: () => Omit<NativeAutoReadSnapshot, 'foreground'>; onError: (key: 'mobile.menu.autoReadFailed') => void; preference?: NativeAutoReadPreference }) {
  const preferred = input.preference ?? (preference ??= createNativeAutoReadPreference(Storage));
  const [store, setStore] = createStore({
    state: { preferred: preferred.state().preferred, available: false, running: false, playingMessageID: null, error: preferred.state().error } as NativeAutoReadState,
    awakeState: 'idle' as NativeAutoReadAwakeState, awakeContext: { scope: '', active: false, foreground: false },
  });
  const running = computed(() => store.state().running);
  const awake = createNativeAutoReadAwake({ awake: input.speech.awake, changed: next => setStore('awakeState', next) });
  const controller = createNativeAutoReadController({ speech: input.speech, preference: preferred, changed: next => setStore('state', next) });
  effect(() => {
    const next = input.snapshot(), foreground = lifecycle() === 'active';
    untracked(() => {
      const prev = store.awakeContext();
      if (prev.scope !== next.scope || prev.active !== next.active || prev.foreground !== foreground) setStore('awakeContext', { scope: next.scope, active: next.active, foreground });
      controller.update({ ...next, foreground });
    });
  });
  effect(() => { const enabled = running() && input.speech.prepared(), ctx = store.awakeContext(); untracked(() => awake.update(enabled && ctx.active && ctx.foreground, ctx.scope)); });
  cleanup(() => { void awake.dispose().catch(() => {}); void controller.dispose(); });
  return {
    ...controller, state: store.state, awakeState: store.awakeState, ready: preferred.ready, retryPreference: preferred.retry,
    mode: () => input.speech.state().settings?.mode,
    async toggle() {
      const scope = store.awakeContext().scope;
      if (!await controller.toggle() && store.awakeContext().scope === scope && input.snapshot().active && lifecycle() === 'active') input.onError('mobile.menu.autoReadFailed');
    },
  };
}
export type NativeAutoRead = ReturnType<typeof createNativeAutoRead>;

/** Mount beside the actual NativeTranscriptBody, inside the same virtualized row lifetime. */
export function NativeAutoReadBody(props: Omit<Parameters<typeof nativeAutoReadBody>[0], 'mode'> & { autoRead: NativeAutoRead }) {
  effect(() => {
    const mode = props.autoRead.state().running ? props.autoRead.mode() : undefined;
    if (!mode) return;
    const body = nativeAutoReadBody({ scope: props.scope, sessionID: props.sessionID, row: props.row, plan: props.plan, streaming: props.streaming, mode });
    if (body.streaming) untracked(() => props.autoRead.streaming(body.reply));
    if (!body.completed) return;
    let second = 0;
    const first = requestAnimationFrame(() => { second = requestAnimationFrame(() => props.autoRead.rendered(body.reply)); });
    cleanup(() => { cancelAnimationFrame(first); cancelAnimationFrame(second); });
  });
  return null;
}
