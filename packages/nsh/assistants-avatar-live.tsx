import { batch, cleanup, computed, effect, Image, lifecycle, reduceMotion, signal, untracked, View } from 'nsh';
import { assistantAvatarSvg } from '../ui/src/lib/assistant-avatar/engine';
import { resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { nativeAssistantAvatarClock, type NativeAvatarLease } from './assistants-avatar-clock';
import { createNativeAssistantFrames } from './assistants-avatar-frame';
import { createActive, createInterval } from './kit';
import { text, type Row } from './model';
import { app, epoch } from './state';

const maxStillAvatarUris = 64, stillAvatarUris = new Map<string, string>();
function cachedStillAvatarUri(seed: string): string {
  const existing = stillAvatarUris.get(seed);
  if (existing) { stillAvatarUris.delete(seed); stillAvatarUris.set(seed, existing); return existing; }
  const uri = 'data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed));
  stillAvatarUris.set(seed, uri);
  if (stillAvatarUris.size > maxStillAvatarUris) { const oldest = stillAvatarUris.keys().next().value; if (oldest !== undefined) stillAvatarUris.delete(oldest); }
  return uri;
}

/** Single-Image static avatar for historical transcript bubbles: avoids double-buffered live frames and LRU thrashing. */
export function StaticAssistantAvatar(props: { bot: Row; size?: number; testID?: string }) {
  const still = computed(() => cachedStillAvatarUri(text(props.bot.avatarSeed) || text(props.bot.id)));
  return <Image testID={props.testID} src={still()} fadeDuration={0} accessible={false} style={{ width: props.size ?? 44, height: props.size ?? 44 }} />;
}

export function AssistantAvatar(props: { bot: Row; size?: number; active?: boolean; paused?: boolean; greeting?: boolean; testID?: string }) {
  const captured = epoch(), alive = createActive(undefined, false);
  const seed = () => text(props.bot.avatarSeed) || text(props.bot.id), still = computed(() => cachedStillAvatarUri(seed()));
  const frame = signal(''), images = [signal(''), signal(untracked(still))] as const, visible = signal<0 | 1>(1);
  let loading: 0 | 1 | undefined, desired = '', failed = '', lease: NativeAvatarLease | null = null, key = '';
  const release = () => { lease?.release(); lease = null; };
  const requestFrame = () => {
    if (loading !== undefined || desired === images[visible()]() || desired === failed) return;
    images[loading = visible() === 0 ? 1 : 0].set(desired);
  };
  const decoded = (slot: 0 | 1, ok: boolean) => {
    if (loading !== slot) return;
    batch(() => { if (ok) visible.set(slot); else failed = images[slot](); loading = undefined; requestFrame(); });
  };
  effect(() => {
    const id = text(props.bot.id), value = seed(), connectionID = app.connection()?.id;
    const eligible = props.active === true && lifecycle() === 'active' && !reduceMotion() && resolveAssistantAvatar(value).animate && captured === epoch();
    const working = props.bot.working === true || !!props.bot.activeContactTurn, paused = props.paused === true;
    const nextKey = JSON.stringify([captured, connectionID, id, value]);
    untracked(() => {
      if (!eligible || key !== nextKey) { release(); frame.set(''); }
      key = nextKey;
      if (!eligible) return;
      if (lease) { lease.working(working); lease.pause(paused); }
      else if (working && !paused) lease = nativeAssistantAvatarClock.subscribe(JSON.stringify([captured, connectionID]), id, value, sample => {
        if (!alive() || captured !== epoch()) return;
        frame.set(sample.uri);
        if (sample.settled) release();
      });
    });
  });
  let greetingFrames: { seed: string; player: ReturnType<typeof createNativeAssistantFrames>; prev: number } | null = null;
  const greetingOn = () => !!props.greeting && lifecycle() === 'active' && !reduceMotion() && captured === epoch() && resolveAssistantAvatar(seed()).animate;
  createInterval(() => {
    const value = seed(), now = performance.now();
    if (!greetingFrames || greetingFrames.seed !== value) greetingFrames = { seed: value, player: createNativeAssistantFrames(value, 'idle'), prev: now };
    frame.set(greetingFrames.player.sample(Math.min(0.1, Math.max(0, (now - greetingFrames.prev) / 1000))));
    greetingFrames.prev = now;
  }, () => greetingOn() ? 1000 / 30 : false);
  effect(() => { if (!greetingOn()) { greetingFrames = null; untracked(() => { if (!lease) frame.set(''); }); } });
  effect(() => { const uri = frame() || still(); untracked(() => { desired = uri; requestFrame(); }); });
  cleanup(release);
  return <View testID={props.testID} style={{ width: props.size ?? 44, height: props.size ?? 44 }}>
    {([0, 1] as const).map(slot => <Image src={images[slot]() || undefined} fadeDuration={0} onLoad={() => decoded(slot, true)} onError={() => decoded(slot, false)} accessible={false} class="absolute inset-0" style={{ opacity: visible() === slot ? 1 : 0 }} />)}
  </View>;
}
