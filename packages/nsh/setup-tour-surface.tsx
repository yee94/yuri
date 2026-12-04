import { cleanup, effect, host, lifecycle, openUrl, signal, Storage, untracked } from 'nsh';
import { nav, settingsCallbacks, type Route, type TourOwner } from './app-navigation';
import { id } from './model';
import { createPageOperations } from './page-operations';
import { bindResourceWebPreview, resourceWebPreviewIntent } from './resource-web-preview';
import { resolveResourceLink } from './resources';
import { native } from './runtime';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import type { VoiceTestAsrAdapter } from './settings-voice-test-core';
import { createNativeSetupTour, NativeSetupTourPage } from './setup-tour';
import { NativeSetupTourDetailPage } from './setup-tour-details';
import { createSetupTourProgress } from './setup-tour-progress';
import { app, type captureHostOperation, report } from './state';

const tourProgress = createSetupTourProgress(Storage);
const tourOwners = new Set<TourOwner>();
const tourRootOperation = signal<ReturnType<typeof captureHostOperation> | null>(null);

export function closeTour(owner: TourOwner) {
  nav.setRoutes(nav.routes().filter(route => !(route.kind === 'setup-tour' || route.kind === 'setup-tour-detail') || route.owner !== owner).filter(route => !(route.kind === 'settings' || route.kind === 'resource-preview') || route.tourOwner !== owner));
}

export async function openSetupTour(directory?: string) {
  const operation = tourRootOperation(), hostID = app.connection()?.id;
  if (!operation?.current() || !hostID) return;
  const saved = await tourProgress.read(hostID);
  if (!operation.current()) return;
  const connection = app.connection(), identity = JSON.stringify([connection?.id, connection?.url, connection?.authorizationID]);
  const retained = [...tourOwners].find(owner => owner.identity === identity && owner.directory === directory);
  if (retained) {
    if (nav.routes().some(route => route.kind === 'setup-tour' && route.owner === retained)) return;
    if (retained.controller.reopen()) nav.push({ kind: 'setup-tour', owner: retained });
    return;
  }
  let owner: TourOwner;
  const controller = createNativeSetupTour({ directory, operation, step: saved?.step,
    onMove: step => { void tourProgress.save(hostID, { step, dismissed: false }).catch(report); },
    onClose: () => { void tourProgress.save(hostID, { step: owner.controller.snapshot().step, dismissed: true }).catch(report); closeTour(owner); },
  });
  owner = { id: id(), hostID, identity, directory, controller };
  tourOwners.add(owner); nav.push({ kind: 'setup-tour', owner });
}

/** Stable display owners survive foreground leases; only operation objects are replaced. */
export function NativeSetupTourOwners() {
  const connection = app.connection();
  const identity = JSON.stringify([connection?.id, connection?.url, connection?.authorizationID]);
  const operations = createPageOperations();
  let assigned: ReturnType<typeof captureHostOperation> | null = null;
  effect(() => {
    const operation = operations.operation();
    untracked(() => {
      assigned = operation; tourRootOperation.set(operation);
      if (!operation?.current()) return;
      for (const owner of tourOwners) if (owner.identity === identity && !owner.controller.current()) void owner.controller.replaceLane(operation).catch(report);
    });
  });
  cleanup(() => {
    for (const owner of tourOwners) if (owner.identity === identity) { closeTour(owner); owner.controller.dispose(); tourOwners.delete(owner); }
    if (tourRootOperation() === assigned) tourRootOperation.set(null);
  });
  return <></>;
}

export function SetupTourRoutePage(props: { route: Extract<Route, { kind: 'setup-tour' }> }) {
  const operations = createPageOperations(() => nav.routes().at(-1) === props.route);
  let binding: { operation: ReturnType<typeof captureHostOperation>; preview: ReturnType<typeof bindResourceWebPreview> } | null = null;
  effect(() => { const operation = operations.operation(); untracked(() => {
    const prior = binding; binding = operation ? { operation, preview: bindResourceWebPreview(operation.scope, native, id) } : null;
    if (prior) void prior.preview.close();
  }); });
  cleanup(() => { if (binding) void binding.preview.close(); });
  const owner = props.route.owner;
  async function readmeLink(href: string) {
    const captured = binding, directory = owner.directory;
    if (!captured?.operation.current()) throw new Error('host_operation_stale');
    const path = directory ? resolveResourceLink(directory + '/README.md', href, directory) : null;
    if (path && directory) {
      if (/\.html?$/i.test(path)) await captured.preview.present({ directory, path });
      else nav.push({ kind: 'resource-preview', directory, path, expectedHost: captured.operation.scope, tourOwner: owner });
    } else if (resourceWebPreviewIntent({ directory: directory ?? '', href }).supported) await captured.preview.present({ directory: directory ?? '', href });
    else {
      if (!/^(?:https?:\/\/|mailto:)/i.test(href) || /^https?:\/\/[^/]*@/i.test(href) || /[\u0000-\u0020\u007f]/.test(href)) throw new Error('unsupported_resource_link');
      if (!(await openUrl(href)).opened) throw new Error('resource_link_failed');
    }
  }
  return <NativeSetupTourPage controller={owner.controller} active={nav.routes().at(-1) === props.route}
    onOpenDetail={detail => { if (owner.controller.current()) nav.push({ kind: 'setup-tour-detail', owner, detail }); }}
    onOpenReadmeLink={readmeLink} />;
}

export function SetupTourDetailRoutePage(props: { route: Extract<Route, { kind: 'setup-tour-detail' }> }) {
  const operations = createPageOperations(() => nav.routes().at(-1) === props.route);
  const recognition = signal<(VoiceTestAsrAdapter & { dispose: () => Promise<void> }) | null>(null);
  const recognitionReady = signal(false);
  let version = 0;
  effect(() => {
    const operation = operations.operation(), active = props.route.detail.kind === 'voice' && props.route.detail.section === 'doubao' && nav.routes().at(-1) === props.route && lifecycle() === 'active';
    untracked(() => {
      const ticket = ++version, prior = recognition(); recognition.set(null); recognitionReady.set(false);
      void (async () => {
        await prior?.dispose();
        if (!active || !operation?.current() || ticket !== version) return;
        const adapter = await createSettingsVoiceRecognitionAdapter({ expectedHost: operation.scope, call: native, on: (name, callback) => host.on(name, callback), current: () => ticket === version && operation.current(), invalidated: () => { if (ticket === version) { const previous = recognition(); recognition.set(null); void previous?.dispose().catch(report); } } });
        if (ticket !== version || !operation.current()) { await adapter.dispose(); return; }
        recognition.set(adapter); recognitionReady.set(true);
      })().catch(cause => { if (ticket === version) recognitionReady.set(true); report(cause); });
    });
  });
  cleanup(() => { version++; const previous = recognition(); recognition.set(null); void previous?.dispose().catch(report); });
  return <NativeSetupTourDetailPage {...settingsCallbacks} detail={props.route.detail} directory={props.route.owner.directory}
    active={nav.routes().at(-1) === props.route} operationToken={operations.operation()} asrAdapter={recognition()} asrReady={recognitionReady()}
    onBack={() => { if (nav.routes().at(-1) === props.route) nav.remove(props.route); }}
    onComplete={() => props.route.owner.controller.completeVoice()} />;
}
