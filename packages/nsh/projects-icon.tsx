import { cleanup, computed, effect, Image, lifecycle, signal, untracked, View } from 'nsh';
import type { JSX } from 'nsh/types';
import { id, type Project } from './model';
import { scheduleResourceRead } from './resources-request';
import { native, type RemoteRuntimeTarget } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app } from './state';

type ProjectMark = Pick<Project, 'id' | 'iconImage'> & { remote?: RemoteRuntimeTarget };
type Flight = { scope: RuntimeScope; readers: number; requestId?: string; result: Promise<string | null> };
type IconCache = { revision: number; images: Map<string, string>; characters: number; flights: Map<string, Flight> };
let cache: IconCache | undefined;

function subscribe(scope: RuntimeScope, revision: number, key: string, projectID: string, updatedAt: number, remote?: RemoteRuntimeTarget) {
  if (cache?.revision !== revision) {
    cache = { revision, images: new Map(), characters: 0, flights: new Map() };
  }
  const owner = cache;
  const cached = owner.images.get(key);
  if (cached) return { result: Promise.resolve(cached), release: () => {} };

  let flight = owner.flights.get(key);
  if (!flight || !sameRuntimeScope(flight.scope, scope)) {
    const current = () => owner === cache && app.hostDisplayRevision() === revision && lifecycle() === 'active'
      && sameRuntimeScope(scope, app.runtimeScope()) && pending.readers > 0;
    const result = scheduleResourceRead(current, async () => {
      const requestId = id();
      pending.requestId = requestId;
      const source = await native<unknown>('resources.read', {
        source: { kind: 'projectIcon', projectID, updatedAt, ...(remote ? { remote } : {}) }, expectedHost: scope, requestId,
      });
      if (!current() || typeof source !== 'string'
        || !/^data:image\/(?:png|jpeg|svg\+xml|webp|x-icon);base64,[A-Za-z0-9+/]+={0,2}$/.test(source)) return null;
      owner.images.set(key, source);
      owner.characters += source.length;
      while (owner.images.size > 64 || owner.characters > 8 * 1024 * 1024) {
        const oldest = owner.images.keys().next().value!;
        owner.characters -= owner.images.get(oldest)!.length;
        owner.images.delete(oldest);
      }
      return source;
    }).catch(() => null).finally(() => {
      pending.requestId = undefined;
      if (owner.flights.get(key) === pending) owner.flights.delete(key);
    });
    const pending: Flight = { scope, readers: 0, result };
    owner.flights.set(key, pending);
    flight = pending;
  }
  const pending = flight;
  pending.readers++;
  return { result: pending.result, release: () => {
    if (--pending.readers !== 0) return;
    if (owner.flights.get(key) === pending) owner.flights.delete(key);
    if (pending.requestId) void native('resources.cancel', { requestId: pending.requestId }).catch(() => {});
  } };
}

/** Only versioned project metadata can select artwork. Each binding owns its decode events. */
export function NativeProjectIcon(props: { project?: ProjectMark; active: boolean; size: number; fallback: JSX.Element }) {
  const identity = computed(() => {
    const projectID = props.project?.id, version = props.project?.iconImage?.updatedAt;
    const remote = props.project?.remote;
    return app.connection() && projectID && version ? JSON.stringify([app.hostDisplayRevision(), projectID, version, remote?.hubId, remote?.hostId, remote?.instanceId, remote?.scopeGeneration]) : '';
  });
  return <Each of={[identity()]} key={key => key}>{binding => {
    const projectID = props.project?.id, version = props.project?.iconImage?.updatedAt;
    const remote = props.project?.remote;
    if (!binding() || !projectID || !version) return props.fallback;
    const key = binding(), revision = app.hostDisplayRevision();
    const cached = cache?.revision === revision ? cache.images.get(key) : undefined;
    const source = signal<string | null>(cached ?? null);
    // A native cache hit paints in the mount batch, before JS receives onLoad.
    const showArtwork = signal(!!cached);
    let live = true;
    cleanup(() => { live = false; });
    const current = () => live && identity() === key;
    effect(() => {
      const scope = app.runtimeScope();
      if (!scope || !props.active || lifecycle() !== 'active' || !current() || untracked(source)) return;
      const subscription = subscribe(scope, revision, key, projectID, version, remote);
      let reading = true;
      void subscription.result.then(value => { if (reading && current()) source.set(value); });
      return () => { reading = false; subscription.release(); };
    });
    return <View style={{ width: props.size, height: props.size, pointerEvents: 'none' }} accessible={false}>
      <If when={current() && !!source()}>
        <Image testID="native-project-image" src={source()!} accessible={false} fadeDuration={0}
          style={{ width: props.size, height: props.size, objectFit: 'contain', opacity: showArtwork() ? 1 : 0 }}
          onLoadStart={() => { if (current()) showArtwork.set(false); }}
          onLoad={() => { if (current()) showArtwork.set(true); }}
          onError={() => { if (current()) { showArtwork.set(false); source.set(null); } }} />
      </If>
      <If when={!showArtwork() || !current()}><View class="absolute inset-0 items-center justify-center">{props.fallback}</View></If>
    </View>;
  }}</Each>;
}
