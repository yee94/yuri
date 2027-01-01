import { cleanup, effect, host, locale, openUrl, platform, Storage, untracked } from 'nsh';
import { showNativeConfirm } from './confirm-dialog';
import { downloadPackage, downloadUpdate, installAndRestart, restartToPackage, runningPackage, shellInfo } from 'nsh/updater';
import { language, t } from './i18n';
import { native } from './runtime';
import { discoverPublicRelease, readPackageReleaseNotes, readReleaseNotes } from './settings-about-release';
import { AboutUpdateSheet } from './settings-about-update-view';
import { NativeToast, type ToastMessage } from './error-notice';
import { createKeySet, createStore } from './kit';
import { checkClientInstaller, checkClientPackage, desktopHostUpdateBusy, installerCoveredByRunningPackage, observeDesktopHostUpdates, restartDesktopUpdate, restoreDesktopClientOffer, type ClientUpdateOffer as Offer } from './desktop-host-update';

type Channel = 'stable' | 'beta';
type Phase = 'idle' | 'checking' | 'downloading' | 'ready' | 'restarting' | 'current' | 'checkFailed' | 'downloadFailed';
const prefKey = 'yuri.clientUpdate.channel', dismissedKey = 'yuri.clientUpdate.dismissedVersion';
const IOS_TESTFLIGHT_URL = 'https://testflight.apple.com/join/rT1dvHjm';
const DESKTOP_BACKGROUND_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const canAutoDownload = (offer: Offer) => offer.kind === 'package' || offer.update.canInstall;

/** Pending version for the root ready toast when download finishes outside the update sheet. */
/** Tracks currently visible update sheets across root notice and About page instances. */
/** Display-only CHANGELOG range for the running and offered versions. */
const [shared, setShared] = createStore({ channel: null as Channel | null, phase: 'idle' as Phase, offer: null as Offer | null, progress: undefined as number | undefined, reloadFailed: false, readyNoticeVersion: null as string | null, releaseNotes: null as { key: string; notes: string | null } | null });
const visibleSheets = createKeySet<string>(), sheetVisible = () => visibleSheets.size() > 0;
let reading: Promise<Channel> | undefined, sheetSerial = 0, launchChecked = false;
const localUpdateBusy = () => shared.phase() === 'checking' || shared.phase() === 'downloading' || shared.phase() === 'restarting';
export const installDesktopHostUpdateObserver = () => observeDesktopHostUpdates(localUpdateBusy);
const PHASE_STATUS: Partial<Record<Phase, Parameters<typeof t>[0]>> = { checking: 'settings.yuri.about.state.checking', current: 'settings.yuri.about.state.upToDate', downloading: 'updateDialog.status.downloading', restarting: 'updateDialog.status.updating', checkFailed: 'settings.yuri.about.toast.checkFailed', downloadFailed: 'updateDialog.error.updateFailed' };

/** Lightweight gate so desktop sidebar chrome mounts zero update hooks/sheets until an offer exists. */
export const hasClientUpdateOffer = () => shared.offer() != null;

/** Task views share the updater's phase. Never mount another sheet or start a feed check. */
export function clientDownloadSnapshot() {
  const phase = shared.phase();
  if (phase !== 'downloading' && phase !== 'ready' && phase !== 'downloadFailed') return null;
  const offer = shared.offer();
  if (!offer) return null;
  return { phase, version: offer.update.version, percent: shared.progress(), retry: canAutoDownload(offer) };
}
const downloadOwners = new Set<() => boolean>();
export function retryClientDownload(version: string) {
  if (shared.phase() !== 'downloadFailed' || shared.offer()?.update.version !== version) return false;
  for (const retry of downloadOwners) if (retry()) return true;
  return false;
}

const [menuCheck, setMenuCheck] = createStore({ requested: false });
export const requestClientUpdateCheck = () => setMenuCheck('requested', true);

export function createSettingsClientUpdate(active: () => boolean, notify: (message: ToastMessage) => void, fixture = false, answersMenuCheck = false) {
  const shell = fixture ? null : shellInfo(), supported = !!shell?.version, sheetKey = `sheet-${++sheetSerial}`;
  const [local, setLocal] = createStore({ open: false, showUnsupported: false });
  const syncSheet = (shown: boolean) => shown ? visibleSheets.add(sheetKey) : visibleSheets.delete(sheetKey);
  const setOpen = (next: boolean) => { setLocal('open', next); syncSheet(next && active()); };
  effect(() => { const shown = local.open() && active(); untracked(() => syncSheet(shown)); });
  cleanup(() => syncSheet(false));

  const busy = () => localUpdateBusy() || desktopHostUpdateBusy();
  const updateLocale = () => language() === 'system' ? locale() : language();
  const desktopRestart = () => !fixture && platform?.desktop === true
    && (shared.offer()?.kind === 'installer' ? typeof installAndRestart === 'function' : typeof restartToPackage === 'function');
  const androidApkInstall = () => {
    const offer = shared.offer();
    return !fixture && platform?.os === 'android'
      && offer?.kind === 'installer'
      && offer.update.canInstall === true
      && typeof installAndRestart === 'function';
  };
  const canRestart = () => !fixture && !shared.reloadFailed() && ((host.available() && host.params?.runtimeReload === true) || desktopRestart() || androidApkInstall());
  const runningVersion = () => runningPackage()?.version ?? shell?.version ?? undefined;
  const readChannel = (): Promise<Channel> => shared.channel() ? Promise.resolve(shared.channel()!) : (reading ??= Storage.getItem(prefKey).then(v => { const s: Channel = v === 'beta' || v == null && shell?.version?.includes('-beta.') ? 'beta' : 'stable'; setShared('channel', s); return s; }).finally(() => { reading = undefined; }));
  effect(() => { if (active()) untracked(() => { void readChannel().catch(() => { if (!busy()) setShared('phase', 'checkFailed'); }); }); });

  const notesQuery = () => {
    const offer = shared.offer(), channel = shared.channel(), from = runningVersion();
    if (!local.open() || !active() || !offer || !channel || !from) return null;
    const to = offer.update.version;
    return { key: JSON.stringify([from, to, channel, offer.kind]), from, to, channel, packageUpdate: offer.kind === 'package' };
  };
  effect(() => {
    const q = notesQuery();
    if (q) untracked(() => {
      if (shared.releaseNotes()?.key === q.key) return;
      setShared('releaseNotes', { key: q.key, notes: null });
      const loadNotes = q.packageUpdate ? readPackageReleaseNotes : readReleaseNotes;
      void loadNotes(q.from, q.to, q.channel).then(notes => { if (shared.releaseNotes()?.key === q.key) setShared('releaseNotes', { key: q.key, notes }); }, () => { if (shared.releaseNotes()?.key === q.key) setShared('releaseNotes', null); });
    });
  });

  async function refresh(changeChannel?: Channel, silent = false) {
    if (busy() || shared.phase() === 'ready' || !active() || (silent && !supported)) return;
    setShared({ phase: 'checking', offer: null });
    const saveChannel = async (v: Channel) => { await Storage.setItem(prefKey, v); setShared('channel', v); };
    try {
      const prev = await readChannel();
      if (!active()) { setShared('phase', 'idle'); return; }
      const next = changeChannel ?? prev;
      if (next !== prev) await saveChannel(next);
      if (!supported) { if (!changeChannel) setLocal('showUnsupported', true); setShared('phase', 'idle'); return; }
      const localeValue = updateLocale();
      const updaterChannels = host.params?.updaterChannels as Record<string, unknown> | undefined;
      const betaFeedUrl = typeof updaterChannels?.beta === 'string' && updaterChannels.beta.startsWith('https://') ? updaterChannels.beta : undefined;
      const updateOpts = { channel: next === 'beta' ? next : undefined, locale: localeValue };
      const packageOpts = next === 'beta' && betaFeedUrl ? { url: betaFeedUrl, locale: localeValue } : updateOpts;
      let found: Offer | null = null;
      let primaryError: unknown = null;
      try {
        const pkg = shell?.packages ? await checkClientPackage(packageOpts) : null;
        if (pkg) found = { kind: 'package', update: pkg };
      } catch (error) {
        primaryError = error;
      }
      if (!found) {
        try {
          const appUpdate = await checkClientInstaller(updateOpts);
          // `shell`: the running OTA package already covers this version and only the installed app is older.
          // Both desktop and mobile skip it when the running package truly covers the offered release, otherwise
          // a freshly applied OTA would immediately re-download the same version as a full installer.
          if (appUpdate && !installerCoveredByRunningPackage(appUpdate)) {
            found = { kind: 'installer', update: appUpdate };
            primaryError = null;
          }
        } catch (error) {
          primaryError ??= error;
        }
      }
      if (primaryError) {
        if (platform?.desktop === true) throw primaryError;
        // Degrade gracefully when an epoch OTA feed is missing/unreachable: discover the latest
        // public release and offer TestFlight on iOS or an explicit GitHub Release download link on
        // Android instead of stranding the user on "unable to check updates". Never executes unsigned packages.
        const current = runningVersion();
        const fallback = current ? await discoverPublicRelease(current, next).catch(() => null) : null;
        if (!fallback) throw primaryError;
        found = {
          kind: 'installer',
          update: {
            version: fallback.version,
            url: platform?.os === 'ios'
              ? IOS_TESTFLIGHT_URL
              : `https://github.com/yee94/yuri/releases/tag/v${fallback.version}`,
            notes: fallback.notes,
            canInstall: false,
            shell: true,
          },
        };
      }
      if (platform?.desktop === true && found && !canAutoDownload(found)) throw new Error('desktop_installer_unavailable');
      const rollback = changeChannel === 'stable' && prev === 'beta' && (runningPackage()?.version ?? shell?.version)?.includes('-beta.') && found?.kind === 'package';
      if (rollback && found) {
        let ok = false;
        try { if (active()) ok = (await showNativeConfirm({ title: t('settings.yuri.about.betaUpdates.rollback.title'), description: t('settings.yuri.about.betaUpdates.rollback.description', { version: found.update.version }), actions: [{ id: 'cancel', label: t('settings.yuri.about.betaUpdates.rollback.actions.cancel'), role: 'cancel' }, { id: 'confirm', label: t('settings.yuri.about.betaUpdates.rollback.actions.confirm') }] })).action === 'confirm'; }
        finally { if (!ok || !active()) await saveChannel(prev); }
        if (!ok || !active()) { setShared('phase', 'idle'); return; }
      }
      setShared({ offer: found, phase: found ? 'idle' : 'current' });
      if (rollback && found && active()) { setOpen(true); await apply(found); }
      else if (!silent && !changeChannel && !found && active()) notify({ kind: 'success', title: t('settings.yuri.about.toast.latestVersion') });
    } catch { setShared('phase', 'checkFailed'); if (!silent && active()) notify({ kind: 'error', title: t('settings.yuri.about.toast.checkFailed') }); }
  }

  async function apply(selected: Offer) {
    if (busy() || shared.phase() === 'ready' || shared.offer() !== selected || !active()) return;
    setShared({ phase: 'downloading', progress: undefined });
    try {
      if (selected.kind === 'installer' && !selected.update.canInstall) { if (platform?.desktop === true || !/^https:\/\//i.test(selected.update.url) || !(await openUrl(selected.update.url)).opened) throw new Error('installer_unavailable'); setOpen(false); setShared('phase', 'idle'); return; }
      const onProgress = ({ received, total }: { received: number; total?: number | null }) => {
        if (total && total > 0) {
          const next = Math.round(Math.min(100, received * 100 / total));
          if (shared.progress() !== next) setShared('progress', next);
        }
      };
      if (platform?.desktop === true) await restoreDesktopClientOffer(selected, shared.channel() ?? 'stable', updateLocale());
      await (selected.kind === 'installer' ? downloadUpdate(onProgress) : downloadPackage(onProgress));
      setShared({ reloadFailed: false, phase: 'ready', ...(!sheetVisible() && platform?.desktop !== true ? { readyNoticeVersion: selected.update.version } : {}) });
    } catch { setShared('phase', 'downloadFailed'); }
  }

  async function restart() {
    if (busy() || shared.phase() !== 'ready' || !canRestart()) return;
    setShared({ phase: 'restarting', readyNoticeVersion: null });
    try {
      if (desktopRestart()) {
        const offer = shared.offer();
        if (!offer) throw new Error('desktop_update_offer_missing');
        if (await restoreDesktopClientOffer(offer, shared.channel() ?? 'stable', updateLocale())) {
          await (offer.kind === 'installer' ? downloadUpdate() : downloadPackage());
        }
        await restartDesktopUpdate(offer);
        return;
      }
      if (androidApkInstall()) {
        await installAndRestart();
        // Android resolves once the system package installer opens; reset to ready so a canceled install can retry.
        setShared({ reloadFailed: false, phase: 'ready' });
        return;
      }
      if (await native<boolean>('runtime.reload') !== true) throw new Error('reload_unavailable');
    } catch {
      if (host.params?.platform === 'windows' || androidApkInstall()) {
        setShared({ reloadFailed: false, phase: 'ready' });
        if (active()) notify({ kind: 'error', title: t('updateDialog.error.updateFailed') });
        return;
      }
      const version = !sheetVisible() && platform?.desktop !== true ? shared.offer()?.update.version ?? null : null;
      setShared({ reloadFailed: true, phase: 'ready', ...(version ? { readyNoticeVersion: version } : {}) });
    }
  }

  if (answersMenuCheck) effect(() => {
    if (!menuCheck.requested() || !active()) return;
    untracked(() => {
      setMenuCheck('requested', false);
      void refresh().then(() => { if (shared.offer() && active()) setOpen(true); });
    });
  });

  const readyActionKey = () => androidApkInstall() ? 'updateDialog.actions.updateNow' : 'updateDialog.actions.restartToUpdate';
  const status = () => shared.phase() === 'ready' ? t(canRestart() ? 'settings.nsh.about.clientUpdateReadyRestart' : 'settings.nsh.about.clientUpdateReady') : PHASE_STATUS[shared.phase()] ? t(PHASE_STATUS[shared.phase()]!) : undefined;
  const actionLabel = () => {
    const p = shared.phase(), sel = shared.offer();
    if (p === 'downloading') {
      const pct = shared.progress();
      return typeof pct === 'number' ? `${t('updateDialog.status.downloading')} ${pct}%` : t('updateDialog.status.downloading');
    }
    return p === 'checking' || p === 'restarting' ? t(PHASE_STATUS[p]!) : p === 'ready' ? t(canRestart() ? readyActionKey() : 'settings.nsh.about.clientUpdated')
      : sel ? t(sel.kind === 'installer' ? 'settings.yuri.about.actions.installNativeToVersion' : 'settings.yuri.about.actions.applyOtaToVersion', { version: sel.update.version }) : t('settings.yuri.about.actions.checkForUpdates');
  };
  const dialogAction = () => {
    const sel = shared.offer(), p = shared.phase();
    if (p === 'ready' || p === 'restarting') return canRestart()
      ? { label: t(p === 'restarting' ? 'updateDialog.status.updating' : readyActionKey()), testID: 'about-client-restart', disabled: p === 'restarting', press: () => { void restart(); } }
      : { label: t('settings.nsh.about.clientUpdated'), testID: 'about-client-done', press: () => setOpen(false) };
    return sel && p !== 'downloading' ? { label: t(sel.kind === 'package' ? 'updateDialog.actions.applyOtaNow' : (platform?.desktop === true || sel.update.canInstall) ? 'updateDialog.actions.downloadUpdate' : 'settings.yuri.about.actions.update'), testID: 'about-client-confirm', press: () => { void apply(sel); } } : undefined;
  };
  const dialog = () => {
    const sel = () => shared.offer(), rangeNotes = () => { const q = notesQuery(), v = shared.releaseNotes(); return q && v?.key === q.key ? v.notes : null; };
    return <AboutUpdateSheet open={local.open() && active()} onClose={() => setOpen(false)} title={t('updateDialog.header.updateAvailable')} currentVersion={runningVersion()} version={sel()?.update.version} notes={rangeNotes() || sel()?.update.notes} busy={shared.phase() === 'downloading'} status={shared.phase() === 'downloadFailed' ? undefined : status()} progress={shared.progress()} progressID="about-client-progress" error={shared.phase() === 'downloadFailed' ? status() : undefined} action={dialogAction()} />;
  };

  return {
    channel: shared.channel, busy, phase: shared.phase, progress: shared.progress, status, offer: shared.offer, showUnsupported: local.showUnsupported, actionLabel, dialog, restart, canRestart,
    openSheet: () => { if (active() && shared.offer()) setOpen(true); },
    pressUpdate: async () => {
      if (!active()) return;
      if (shared.phase() === 'ready' && canRestart()) await restart();
      else if (shared.offer() && shared.phase() !== 'checking') setOpen(true);
      else {
        await refresh();
        if (platform?.desktop === true && shared.offer() && active()) setOpen(true);
      }
    },
    checkSilently: async () => { await refresh(undefined, true); return shared.phase() === 'idle' ? shared.offer() : null; },
    downloadSilently: (selected?: Offer) => { const f = selected ?? shared.offer(); if (f && active() && !busy() && shared.phase() !== 'ready' && canAutoDownload(f)) void apply(f); },
    updateNow: () => { const f = shared.offer(); if (f && active() && !busy() && shared.phase() !== 'ready') { setOpen(true); void apply(f); } },
    changeChannel: (enabled: boolean) => refresh(enabled ? 'beta' : 'stable'),
  };
}

/** One silent check per process launch; desktop auto-downloads installable updates in the background and surfaces progress/restart in the sidebar footer. */
export function NativeClientUpdateNotice(props: { active: () => boolean; ready: () => boolean }) {
  const [state, setState] = createStore({ notice: null as ToastMessage | null, kind: null as 'available' | 'ready' | null });
  const client = createSettingsClientUpdate(props.active, () => {});
  const retry = () => {
    const offer = client.offer();
    if (!props.active() || !offer || client.busy() || !canAutoDownload(offer)) return false;
    client.downloadSilently(offer);
    return client.phase() === 'downloading';
  };
  downloadOwners.add(retry);
  cleanup(() => { downloadOwners.delete(retry); });
  const clear = () => setState({ notice: null, kind: null });

  const runSilentCheck = async () => {
    const found = await client.checkSilently();
    if (!found || !props.active() || shared.phase() !== 'idle' || sheetVisible()) return;
    if (platform?.desktop === true) {
      if (canAutoDownload(found)) client.downloadSilently(found);
      return;
    }
    const version = found.update.version;
    if (await Storage.getItem(dismissedKey).catch(() => null) === version || client.offer() !== found || !props.active() || shared.phase() !== 'idle' || sheetVisible()) return;
    setState({ kind: 'available', notice: { kind: 'info', icon: 'download', title: t('mobileUpdate.toast.available.title'), description: t('mobileUpdate.ota.toast.available.description', { version }),
      action: { label: t('settings.yuri.about.actions.update'), onPress: () => { clear(); client.updateNow(); } },
      dismiss: { label: t('mobileUpdate.toast.actions.dismiss'), onPress: () => { clear(); void Storage.setItem(dismissedKey, version).catch(() => {}); } } } });
  };

  effect(() => {
    if (launchChecked || !props.active() || !props.ready()) return;
    launchChecked = true;
    untracked(() => { void runSilentCheck(); });
  });
  effect(() => {
    if (platform?.desktop !== true || !props.active() || !props.ready() || typeof setInterval !== 'function') return;
    const timer = setInterval(() => {
      if (props.active() && props.ready() && !client.busy() && shared.phase() !== 'ready') {
        void runSilentCheck();
      }
    }, DESKTOP_BACKGROUND_CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  });
  effect(() => {
    const shown = sheetVisible(), p = shared.phase(), version = shared.readyNoticeVersion(), active = props.active(), ready = props.ready();
    untracked(() => {
      if (shown) { setShared('readyNoticeVersion', null); clear(); return; }
      if (state.kind() === 'available' && p !== 'idle') clear();
      if (!version || !active || !ready) return;
      setShared('readyNoticeVersion', null);
      if (p !== 'ready') return;
      const restartable = client.canRestart();
      const offer = client.offer();
      const apkInstall = platform?.os === 'android' && offer?.kind === 'installer' && offer.update.canInstall === true;
      setState({ kind: 'ready', notice: { kind: 'success', icon: 'check', title: t('settings.nsh.about.clientUpdateReadyTitle'),
        description: restartable ? t('settings.nsh.about.clientUpdateReadyDescription', { version }) : t('settings.nsh.about.clientUpdateReady'),
        action: restartable ? { label: t(apkInstall ? 'updateDialog.actions.updateNow' : 'updateDialog.actions.restartToUpdate'), onPress: () => { clear(); void client.restart(); } } : { label: t('settings.nsh.about.clientUpdated'), onPress: clear },
        dismiss: { label: t('updateDialog.actions.later'), onPress: clear } } });
    });
  });

  const ClientDialog = client.dialog;
  return <><NativeToast testID="client-update-notice" message={state.notice()} active={props.active()} /><ClientDialog /></>;
}
