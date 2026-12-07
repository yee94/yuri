import { cleanup, effect, host, lifecycle, openUrl, signal, Storage, untracked } from 'nsh';
import { nav, settingsCallbacks, type Route, type TourOwner } from './app-navigation';
import { createScopeLane, createStore, type ScopeLane } from './kit';
import { id } from './model';
import { bindResourceWebPreview, resourceWebPreviewIntent } from './resource-web-preview';
import { resolveResourceLink } from './resources';
import { native } from './runtime';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import type { VoiceTestAsrAdapter } from './settings-voice-test-core';
import { createNativeSetupTour, NativeSetupTourPage } from './setup-tour';
import { NativeSetupTourDetailPage } from './setup-tour-details';
import { createSetupTourProgress } from './setup-tour-progress';
import { app, report } from './state';

const tourProgress = createSetupTourProgress(Storage), tourOwners = new Set<TourOwner>(), tourRootOperation = signal<ScopeLane | null>(null);
const connectionIdentity = () => { const c = app.connection(); return JSON.stringify([c?.id, c?.url, c?.authorizationID]); };
export const closeTour = (owner: TourOwner) => nav.setRoutes(nav.routes().filter(r => !((r.kind === 'setup-tour' || r.kind === 'setup-tour-detail') && r.owner === owner) && !((r.kind === 'settings' || r.kind === 'resource-preview') && r.tourOwner === owner)));

export async function openSetupTour(directory?: string) {
  const operation = tourRootOperation(), hostID = app.connection()?.id;
  if (!operation?.current() || !hostID) return;
  const saved = await tourProgress.read(hostID);
  if (!operation.current()) return;
  const identity = connectionIdentity(), retained = [...tourOwners].find(o => o.identity === identity && o.directory === directory);
  if (retained) { if (!nav.routes().some(r => r.kind === 'setup-tour' && r.owner === retained) && retained.controller.reopen()) nav.push({ kind: 'setup-tour', owner: retained }); return; }
  let owner: TourOwner;
  const controller = createNativeSetupTour({
    directory, operation, step: saved?.step,
    onMove: step => { void tourProgress.save(hostID, { step, dismissed: false }).catch(report); },
    onClose: () => { void tourProgress.save(hostID, { step: owner.controller.snapshot().step, dismissed: true }).catch(report); closeTour(owner); },
  });
  tourOwners.add((owner = { id: id(), hostID, identity, directory, controller }));
  nav.push({ kind: 'setup-tour', owner });
}

/** Stable display owners survive foreground leases; only operation objects are replaced. */
export function NativeSetupTourOwners() {
  const identity = connectionIdentity(), scope = createScopeLane();
  let assigned: ScopeLane | null = null;
  effect(() => {
    const operation = scope.lane();
    untracked(() => {
      assigned = operation; tourRootOperation.set(operation);
      if (operation?.current()) for (const owner of tourOwners) if (owner.identity === identity && !owner.controller.current()) void owner.controller.replaceLane(operation).catch(report);
    });
  });
  cleanup(() => {
    for (const owner of tourOwners) if (owner.identity === identity) { closeTour(owner); owner.controller.dispose(); tourOwners.delete(owner); }
    if (tourRootOperation() === assigned) tourRootOperation.set(null);
  });
  return <></>;
}

export function SetupTourRoutePage(props: { route: Extract<Route, { kind: 'setup-tour' }> }) {
  const scope = createScopeLane({ active: () => nav.routes().at(-1) === props.route }), owner = props.route.owner;
  let binding: { operation: ScopeLane; preview: ReturnType<typeof bindResourceWebPreview> } | null = null;
  effect(() => { const operation = scope.lane(); untracked(() => { const prior = binding; binding = operation ? { operation, preview: bindResourceWebPreview(operation.scope, native, id) } : null; if (prior) void prior.preview.close(); }); });
  cleanup(() => { if (binding) void binding.preview.close(); });
  async function readmeLink(href: string) {
    const captured = binding, directory = owner.directory;
    if (!captured?.operation.current()) throw new Error('host_operation_stale');
    const path = directory ? resolveResourceLink(directory + '/README.md', href, directory) : null;
    if (path && directory) { if (/\.html?$/i.test(path)) await captured.preview.present({ directory, path }); else nav.push({ kind: 'resource-preview', directory, path, expectedHost: captured.operation.scope, tourOwner: owner }); }
    else if (resourceWebPreviewIntent({ directory: directory ?? '', href }).supported) await captured.preview.present({ directory: directory ?? '', href });
    else if (!/^(?:https?:\/\/|mailto:)/i.test(href) || /^https?:\/\/[^/]*@/i.test(href) || /[\u0000-\u0020\u007f]/.test(href)) throw new Error('unsupported_resource_link');
    else if (!(await openUrl(href)).opened) throw new Error('resource_link_failed');
  }
  return <NativeSetupTourPage controller={owner.controller} active={nav.routes().at(-1) === props.route} onOpenDetail={detail => { if (owner.controller.current()) nav.push({ kind: 'setup-tour-detail', owner, detail }); }} onOpenReadmeLink={readmeLink} />;
}

export function SetupTourDetailRoutePage(props: { route: Extract<Route, { kind: 'setup-tour-detail' }> }) {
  const scope = createScopeLane({ active: () => nav.routes().at(-1) === props.route });
  const [asr, setAsr] = createStore({ adapter: null as (VoiceTestAsrAdapter & { dispose: () => Promise<void> }) | null, ready: false });
  let version = 0;
  const dropAdapter = () => { const prev = asr.adapter(); setAsr('adapter', null); void prev?.dispose().catch(report); };
  effect(() => {
    const operation = scope.lane(), active = props.route.detail.kind === 'voice' && props.route.detail.section === 'doubao' && nav.routes().at(-1) === props.route && lifecycle() === 'active';
    untracked(() => {
      const ticket = ++version, prior = asr.adapter(); setAsr({ adapter: null, ready: false });
      void (async () => {
        await prior?.dispose();
        if (!active || !operation?.current() || ticket !== version) return;
        const adapter = await createSettingsVoiceRecognitionAdapter({ expectedHost: operation.scope, call: native, on: (name, cb) => host.on(name, cb), current: () => ticket === version && operation.current(), invalidated: () => { if (ticket === version) dropAdapter(); } });
        if (ticket !== version || !operation.current()) { await adapter.dispose(); return; }
        setAsr({ adapter, ready: true });
      })().catch(cause => { if (ticket === version) setAsr('ready', true); report(cause); });
    });
  });
  cleanup(() => { version++; dropAdapter(); });
  return <NativeSetupTourDetailPage {...settingsCallbacks} detail={props.route.detail} directory={props.route.owner.directory} active={nav.routes().at(-1) === props.route} operationToken={scope.lane()} asrAdapter={asr.adapter()} asrReady={asr.ready()} onBack={() => { if (nav.routes().at(-1) === props.route) nav.remove(props.route); }} onComplete={() => props.route.owner.controller.completeVoice()} />;
}
