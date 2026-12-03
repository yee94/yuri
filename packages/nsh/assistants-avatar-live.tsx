import { batch, cleanup, computed, effect, Image, lifecycle, reduceMotion, signal, untracked, View } from 'nsh';
import { assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { nativeAssistantAvatarClock, type NativeAvatarLease } from './assistants-avatar-clock';
import { createNativeAssistantFrames } from './assistants-avatar-frame';
import { text, type Row } from './model';
import { app, epoch } from './state';

const maxStillAvatarUris = 64;
const stillAvatarUris = new Map<string, string>();

function cachedStillAvatarUri(seed: string): string {
  const existing = stillAvatarUris.get(seed);
  if (existing) {
    stillAvatarUris.delete(seed);
    stillAvatarUris.set(seed, existing);
    return existing;
  }
  const uri = 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed));
  stillAvatarUris.set(seed, uri);
  if (stillAvatarUris.size > maxStillAvatarUris) {
    const oldest = stillAvatarUris.keys().next().value;
    if (oldest !== undefined) stillAvatarUris.delete(oldest);
  }
  return uri;
}

/** Single-Image static avatar for historical transcript bubbles: avoids double-buffered live frames and LRU thrashing. */
export function StaticAssistantAvatar(props: { bot: Row; size?: number; testID?: string }) {
  const seed = () => text(props.bot.avatarSeed) || text(props.bot.id);
  const still = computed(() => cachedStillAvatarUri(seed()));
  const size = () => props.size ?? 44;
  return <Image testID={props.testID} src={still()} fadeDuration={0} accessible={false} style={{ width: size(), height: size() }} />;
}

export function AssistantAvatar(props: { bot: Row; size?: number; active?: boolean; paused?: boolean; greeting?: boolean; testID?: string }) {
  const captured = epoch();
  const seed = () => text(props.bot.avatarSeed) || text(props.bot.id);
  const still = computed(() => cachedStillAvatarUri(seed()));
  const frame = signal('');
  const images = [signal(''), signal(untracked(still))] as const;
  const visible = signal<0 | 1>(1);
  let loading: 0 | 1 | undefined;
  let desired = '';
  let failed = '';
  const requestFrame = () => {
    if (loading !== undefined || desired === images[visible()]() || desired === failed) return;
    loading = visible() === 0 ? 1 : 0;
    images[loading].set(desired);
  };
  function decoded(slot: 0 | 1, success: boolean) {
    if (loading !== slot) return;
    batch(() => {
      if (success) visible.set(slot);
      else failed = images[slot]();
      loading = undefined;
      requestFrame();
    });
  }
  let lease: NativeAvatarLease | null = null, key = '', alive = true;
  const release = () => { lease?.release(); lease = null; };
  effect(() => {
    const identity = text(props.bot.id), value = seed(), connectionID = app.connection()?.id;
    const eligible = props.active === true && lifecycle() === 'active' && !reduceMotion() && resolveAssistantAvatar(value).animate && captured === epoch();
    const working = props.bot.working === true || !!props.bot.activeContactTurn;
    const paused = props.paused === true;
    const nextKey = JSON.stringify([captured, connectionID, identity, value]);
    untracked(() => {
      if (!eligible || key !== nextKey) { release(); frame.set(''); }
      key = nextKey;
      if (!eligible) return;
      if (lease) { lease.working(working); lease.pause(paused); }
      else if (working && !paused) lease = nativeAssistantAvatarClock.subscribe(JSON.stringify([captured, connectionID]), identity, value, sample => {
        if (!alive || captured !== epoch()) return;
        frame.set(sample.uri);
        if (sample.settled) release();
      });
    });
  });
  effect(() => {
    if (!props.greeting || lifecycle() !== 'active' || reduceMotion() || captured !== epoch()) return;
    const value = seed();
    if (!resolveAssistantAvatar(value).animate) return;
    const frames = createNativeAssistantFrames(value, 'idle');
    let previous = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      frame.set(frames.sample(Math.min(0.1, Math.max(0, (now - previous) / 1000))));
      previous = now;
    }, 1000 / 30);
    return () => { clearInterval(timer); frame.set(''); };
  });
  effect(() => {
    const uri = frame() || still();
    untracked(() => { desired = uri; requestFrame(); });
  });
  cleanup(() => { alive = false; release(); });
  return <View testID={props.testID} style={{ width: props.size ?? 44, height: props.size ?? 44 }}>
    <Image src={images[0]() || undefined} fadeDuration={0} onLoad={() => decoded(0, true)} onError={() => decoded(0, false)} accessible={false}
      class="absolute inset-0" style={{ opacity: visible() === 0 ? 1 : 0 }} />
    <Image src={images[1]() || undefined} fadeDuration={0} onLoad={() => decoded(1, true)} onError={() => decoded(1, false)} accessible={false}
      class="absolute inset-0" style={{ opacity: visible() === 1 ? 1 : 0 }} />
  </View>;
}
