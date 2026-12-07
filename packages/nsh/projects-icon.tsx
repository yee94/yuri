import { cleanup, computed, effect, Image, lifecycle, platform, signal, untracked, View } from 'nsh';
import type { JSX } from 'nsh/types';
import { id, type Project } from './model';
import { scheduleResourceRead } from './resources-request';
import { native, type RemoteRuntimeTarget } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app } from './state';

type ProjectMark = Pick<Project, 'id' | 'iconImage'> & { remote?: RemoteRuntimeTarget };
type Flight = { scope: RuntimeScope; readers: number; requestId?: string; result: Promise<string | null> };
let cache: { revision: number; images: Map<string, string>; characters: number; flights: Map<string, Flight> } | undefined;

const isDesktopIconRuntime = () => {
  try {
    return platform?.desktop === true;
  } catch {
    return false;
  }
};
const isIconForeground = () => (isDesktopIconRuntime() ? lifecycle() !== 'background' : lifecycle() === 'active');

function subscribe(scope: RuntimeScope, revision: number, key: string, projectID: string, updatedAt: number, remote?: RemoteRuntimeTarget) {
  if (cache?.revision !== revision) cache = { revision, images: new Map(), characters: 0, flights: new Map() };
  const owner = cache, cached = owner.images.get(key);
  if (cached) return { result: Promise.resolve(cached), release: () => {} };
  let flight = owner.flights.get(key);
  if (!flight || !sameRuntimeScope(flight.scope, scope)) {
    const current = () => owner === cache && app.hostDisplayRevision() === revision && isIconForeground() && sameRuntimeScope(scope, app.runtimeScope()) && pending.readers > 0;
    const result = scheduleResourceRead(current, async () => {
      const requestId = pending.requestId = id();
      const source = await native<unknown>('resources.read', { source: { kind: 'projectIcon', projectID, updatedAt, ...(remote ? { remote } : {}) }, expectedHost: scope, requestId });
      if (!current() || typeof source !== 'string' || !/^data:image\/(?:png|jpeg|svg\+xml|webp|x-icon);base64,[A-Za-z0-9+/]+={0,2}$/.test(source)) return null;
      owner.images.set(key, source); owner.characters += source.length;
      while (owner.images.size > 64 || owner.characters > 8 * 1024 * 1024) { const oldest = owner.images.keys().next().value!; owner.characters -= owner.images.get(oldest)!.length; owner.images.delete(oldest); }
      return source;
    }).catch(() => null).finally(() => { pending.requestId = undefined; if (owner.flights.get(key) === pending) owner.flights.delete(key); });
    const pending: Flight = flight = { scope, readers: 0, result };
    owner.flights.set(key, pending);
  }
  const pending = flight; pending.readers++;
  return {
    result: pending.result,
    release() { if (--pending.readers === 0) { if (owner.flights.get(key) === pending) owner.flights.delete(key); if (pending.requestId) void native('resources.cancel', { requestId: pending.requestId }).catch(() => {}); } },
  };
}

/** Only versioned project metadata can select artwork. Each binding owns its decode events. */
export function NativeProjectIcon(props: { project?: ProjectMark; active: boolean; size: number; fallback: JSX.Element }) {
  const identity = computed(() => { const p = props.project, r = p?.remote; return app.connection() && p?.id && p.iconImage?.updatedAt ? JSON.stringify([app.hostDisplayRevision(), p.id, p.iconImage.updatedAt, r?.hubId, r?.hostId, r?.instanceId, r?.scopeGeneration]) : ''; });
  return <Each of={[identity()]} key={k => k}>{binding => {
    const pid = props.project?.id, ver = props.project?.iconImage?.updatedAt, remote = props.project?.remote;
    if (!binding() || !pid || !ver) return props.fallback;
    const key = binding(), rev = app.hostDisplayRevision(), cached = cache?.revision === rev ? cache.images.get(key) : undefined;
    const source = signal<string | null>(cached ?? null), showArtwork = signal(!!cached);
    let live = true; cleanup(() => { live = false; });
    const current = () => live && identity() === key;
    effect(() => {
      const scope = app.runtimeScope();
      if (!scope || !props.active || !isIconForeground() || !current() || untracked(source)) return;
      const sub = subscribe(scope, rev, key, pid, ver, remote); let reading = true;
      void sub.result.then(v => { if (reading && current()) source.set(v); });
      return () => { reading = false; sub.release(); };
    });
    return <View style={{ width: props.size, height: props.size, pointerEvents: 'none' }} accessible={false}>
      <If when={current() && !!source()}><Image testID="native-project-image" src={source()!} accessible={false} fadeDuration={0} style={{ width: props.size, height: props.size, objectFit: 'contain', opacity: showArtwork() ? 1 : 0 }} onLoadStart={() => { if (current()) showArtwork.set(false); }} onLoad={() => { if (current()) showArtwork.set(true); }} onError={() => { if (current()) { showArtwork.set(false); source.set(null); } }} /></If>
      <If when={!showArtwork() || !current()}><View class="absolute inset-0 items-center justify-center">{props.fallback}</View></If>
    </View>;
  }}</Each>;
}
