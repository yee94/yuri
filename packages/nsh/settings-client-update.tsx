import { cleanup, effect, host, locale, openUrl, signal, Storage, untracked } from 'nsh';
import { showNativeConfirm } from './confirm-dialog';
import { checkForPackage, checkForUpdate, downloadPackage, runningPackage, shellInfo, type AppUpdate, type PackageUpdate } from 'nsh/updater';
import { language, t } from './i18n';
import { native } from './runtime';
import { readReleaseNotes } from './settings-about-release';
import { AboutUpdateSheet } from './settings-about-update-view';
import { NativeToast, type ToastMessage } from './error-notice';

type Offer = { kind: 'package'; update: PackageUpdate } | { kind: 'installer'; update: AppUpdate };
type Channel = 'stable' | 'beta';
type Phase = 'idle' | 'checking' | 'downloading' | 'ready' | 'restarting' | 'current' | 'checkFailed' | 'downloadFailed';
const preference = 'yuri.clientUpdate.channel';
const channel = signal<Channel | null>(null);
const phase = signal<Phase>('idle');
const offer = signal<Offer | null>(null);
const progress = signal<number | undefined>(undefined);
const reloadFailed = signal(false);
/** Pending version for the root ready toast when download finishes outside the update sheet. */
const readyNoticeVersion = signal<string | null>(null);
/** Tracks currently visible update sheets across root notice and About page instances. */
const visibleSheets = new Set<symbol>();
const sheetVisible = signal(false);
/** Display-only CHANGELOG fallback for signed manifests published without notes. */
const releaseNotes = signal<{ key: string; notes: string | null } | null>(null);
let reading: Promise<Channel> | undefined;

export function createSettingsClientUpdate(active: () => boolean, notify: (message: ToastMessage) => void, fixture = false) {
  const shell = fixture ? null : shellInfo();
  const supported = !!shell?.version;
  const open = signal(false), showUnsupported = signal(false);
  const sheetToken = Symbol('client-update-sheet');
  const syncSheetVisibility = (shown: boolean) => {
    const had = visibleSheets.has(sheetToken);
    if (shown === had) return;
    if (shown) visibleSheets.add(sheetToken);
    else visibleSheets.delete(sheetToken);
    sheetVisible.set(visibleSheets.size > 0);
  };
  function setOpen(next: boolean) {
    open.set(next);
    syncSheetVisibility(next && active());
  }
  effect(() => {
    const shown = open() && active();
    untracked(() => syncSheetVisibility(shown));
  });
  cleanup(() => syncSheetVisibility(false));
  const busy = () => phase() === 'checking' || phase() === 'downloading' || phase() === 'restarting';
  const canReload = () => !fixture && host.available() && host.params?.runtimeReload === true;
  const canRestart = () => canReload() && !reloadFailed();
  function readChannel(): Promise<Channel> {
    const current = channel();
    if (current) return Promise.resolve(current);
    return reading ??= Storage.getItem(preference).then(value => {
      const selected = value === 'beta' || value == null && shell?.version?.includes('-beta.') ? 'beta' : 'stable';
      channel.set(selected);
      return selected;
    }).finally(() => { reading = undefined; });
  }
  effect(() => {
    if (active()) untracked(() => { void readChannel().catch(() => { if (!busy()) phase.set('checkFailed'); }); });
  });
  const runningVersion = () => runningPackage()?.version ?? shell?.version ?? undefined;
  const notesQuery = () => {
    const found = offer(), selected = channel(), from = runningVersion();
    if (!open() || !active() || !found || found.update.notes || !selected || !from) return null;
    return { key: JSON.stringify([from, found.update.version, selected]), from, to: found.update.version, channel: selected };
  };
  effect(() => {
    const query = notesQuery();
    if (!query) return;
    untracked(() => {
      if (releaseNotes()?.key === query.key) return;
      releaseNotes.set({ key: query.key, notes: null });
      void readReleaseNotes(query.from, query.to, query.channel).then(notes => { if (releaseNotes()?.key === query.key) releaseNotes.set({ key: query.key, notes }); },
        () => { if (releaseNotes()?.key === query.key) releaseNotes.set(null); });
    });
  });
  const fallbackNotes = () => { const query = notesQuery(), value = releaseNotes(); return query && value?.key === query.key ? value.notes : null; };

  async function check(next: Channel): Promise<Offer | null> {
    const options = { channel: next === 'beta' ? next : undefined, locale: language() === 'system' ? locale() : language() };
    const pkg = shell?.packages ? await checkForPackage(options) : null;
    if (pkg) return { kind: 'package', update: pkg };
    const app = await checkForUpdate(options);
    return app ? { kind: 'installer', update: app } : null;
  }

  async function refresh(changeChannel?: Channel, silent = false) {
    if (busy() || phase() === 'ready' || !active()) return;
    if (silent && !supported) return;
    phase.set('checking');
    offer.set(null);
    const save = async (value: Channel) => {
      await Storage.setItem(preference, value);
      channel.set(value);
    };
    try {
      const previous = await readChannel();
      if (!active()) { phase.set('idle'); return; }
      const next = changeChannel ?? previous;
      if (next !== previous) await save(next);
      if (!supported) {
        if (!changeChannel) showUnsupported.set(true);
        phase.set('idle');
        return;
      }
      const found = await check(next);
      const rollback = changeChannel === 'stable' && previous === 'beta' && (runningPackage()?.version ?? shell?.version)?.includes('-beta.') && found?.kind === 'package';
      if (rollback) {
        let accepted = false;
        try {
          if (active()) accepted = (await showNativeConfirm({ title: t('settings.yuri.about.betaUpdates.rollback.title'),
          description: t('settings.yuri.about.betaUpdates.rollback.description', { version: found.update.version }),
          actions: [{ id: 'cancel', label: t('settings.yuri.about.betaUpdates.rollback.actions.cancel'), role: 'cancel' },
            { id: 'confirm', label: t('settings.yuri.about.betaUpdates.rollback.actions.confirm') }] })).action === 'confirm';
        } finally {
          if (!accepted || !active()) await save(previous);
        }
        if (!accepted || !active()) { phase.set('idle'); return; }
      }
      offer.set(found);
      phase.set(found ? 'idle' : 'current');
      if (rollback && found && active()) { setOpen(true); await apply(found); }
      else if (!silent && !changeChannel && !found && active()) notify({ kind: 'success', title: t('settings.yuri.about.toast.latestVersion') });
    } catch {
      phase.set('checkFailed');
      if (!silent && active()) notify({ kind: 'error', title: t('settings.yuri.about.toast.checkFailed') });
    }
  }

  async function apply(selected: Offer) {
    if (busy() || phase() === 'ready' || offer() !== selected || !active()) return;
    phase.set('downloading');
    progress.set(undefined);
    try {
      if (selected.kind === 'installer') {
        if (!/^https:\/\//i.test(selected.update.url) || !(await openUrl(selected.update.url)).opened) throw new Error('installer_unavailable');
        setOpen(false);
        phase.set('idle');
        return;
      }
      await downloadPackage(({ received, total }) => {
        if (total && total > 0) progress.set(Math.min(100, received * 100 / total));
      });
      reloadFailed.set(false);
      phase.set('ready');
      if (!sheetVisible()) readyNoticeVersion.set(selected.update.version);
    } catch { phase.set('downloadFailed'); }
  }

  async function restart() {
    if (phase() !== 'ready' || !canRestart()) return;
    phase.set('restarting');
    readyNoticeVersion.set(null);
    try {
      const ok = await native<boolean>('runtime.reload');
      if (ok !== true) throw new Error('reload_unavailable');
    } catch {
      reloadFailed.set(true);
      phase.set('ready');
      if (!sheetVisible()) {
        const version = offer()?.update.version;
        if (version) readyNoticeVersion.set(version);
      }
    }
  }

  async function pressUpdate() {
    if (!active()) return;
    if (phase() === 'ready' && canRestart()) { await restart(); return; }
    if (offer() && phase() !== 'checking') setOpen(true);
    else await refresh();
  }

  const status = () => {
    switch (phase()) {
      case 'checking': return t('settings.yuri.about.state.checking');
      case 'current': return t('settings.yuri.about.state.upToDate');
      case 'downloading': return t('updateDialog.status.downloading');
      case 'restarting': return t('updateDialog.status.updating');
      case 'ready': return canRestart() ? t('settings.nsh.about.clientUpdateReadyRestart') : t('settings.nsh.about.clientUpdateReady');
      case 'checkFailed': return t('settings.yuri.about.toast.checkFailed');
      case 'downloadFailed': return t('updateDialog.error.updateFailed');
      default: return undefined;
    }
  };

  const actionLabel = () => {
    const selected = offer();
    if (phase() === 'checking') return t('settings.yuri.about.state.checking');
    if (phase() === 'restarting') return t('updateDialog.status.updating');
    if (phase() === 'ready') return canRestart() ? t('updateDialog.actions.restartToUpdate') : t('settings.nsh.about.clientUpdated');
    if (selected) return t(selected.kind === 'installer' ? 'settings.yuri.about.actions.installNativeToVersion' : 'settings.yuri.about.actions.applyOtaToVersion', { version: selected.update.version });
    return t('settings.yuri.about.actions.checkForUpdates');
  };
  const dialogAction = () => {
    const selected = offer(), currentPhase = phase();
    if (currentPhase === 'ready' || currentPhase === 'restarting') {
      if (canRestart()) return {
        label: currentPhase === 'restarting' ? t('updateDialog.status.updating') : t('updateDialog.actions.restartToUpdate'),
        testID: 'about-client-restart',
        disabled: currentPhase === 'restarting',
        press: () => { void restart(); },
      };
      return {
        label: t('settings.nsh.about.clientUpdated'),
        testID: 'about-client-done',
        press: () => setOpen(false),
      };
    }
    if (selected && currentPhase !== 'downloading') return {
      label: t(selected.kind === 'package' ? 'updateDialog.actions.applyOtaNow' : 'settings.yuri.about.actions.update'),
      testID: 'about-client-confirm', press: () => { void apply(selected); },
    };
    return undefined;
  };
  const dialog = () => {
    const selected = () => offer();
    return <AboutUpdateSheet open={open() && active()} onClose={() => setOpen(false)} title={t('updateDialog.header.updateAvailable')}
      currentVersion={runningVersion()} version={selected()?.update.version} notes={selected()?.update.notes || fallbackNotes()}
      busy={phase() === 'downloading'} status={phase() === 'downloadFailed' ? undefined : status()} progress={progress()}
      progressID="about-client-progress" error={phase() === 'downloadFailed' ? status() : undefined}
      action={dialogAction()} />;
  };
  async function checkSilently() {
    await refresh(undefined, true);
    return phase() === 'idle' ? offer() : null;
  }
  function updateNow() {
    const found = offer();
    if (!found || !active() || busy() || phase() === 'ready') return;
    setOpen(true);
    void apply(found);
  }
  return { channel, busy, phase, status, offer, showUnsupported, actionLabel, dialog, pressUpdate, checkSilently, updateNow,
    restart, canRestart,
    changeChannel: (enabled: boolean) => refresh(enabled ? 'beta' : 'stable') };
}

const dismissedVersionKey = 'yuri.clientUpdate.dismissedVersion';
let launchChecked = false;

/** One silent check per process launch; the notice only offers what the About page would offer. */
export function NativeClientUpdateNotice(props: { active: () => boolean; ready: () => boolean }) {
  const notice = signal<ToastMessage | null>(null);
  const noticeKind = signal<'available' | 'ready' | null>(null);
  const client = createSettingsClientUpdate(props.active, () => {});
  function clearNotice() {
    notice.set(null);
    noticeKind.set(null);
  }
  async function announce() {
    const found = await client.checkSilently();
    if (!found || !props.active() || phase() !== 'idle' || sheetVisible()) return;
    const version = found.update.version;
    const dismissed = await Storage.getItem(dismissedVersionKey).catch(() => null);
    if (dismissed === version || client.offer() !== found || !props.active() || phase() !== 'idle' || sheetVisible()) return;
    noticeKind.set('available');
    notice.set({
      kind: 'info',
      icon: 'download',
      title: t('mobileUpdate.toast.available.title'),
      description: t('mobileUpdate.ota.toast.available.description', { version }),
      action: { label: t('settings.yuri.about.actions.update'), onPress: () => { clearNotice(); client.updateNow(); } },
      dismiss: { label: t('mobileUpdate.toast.actions.dismiss'), onPress: () => {
        clearNotice();
        void Storage.setItem(dismissedVersionKey, version).catch(() => {});
      } },
    });
  }
  effect(() => {
    if (launchChecked || !props.active() || !props.ready()) return;
    launchChecked = true;
    untracked(() => { void announce(); });
  });
  effect(() => {
    const shown = sheetVisible(), currentPhase = phase();
    untracked(() => {
      if (shown) {
        readyNoticeVersion.set(null);
        clearNotice();
        return;
      }
      if (noticeKind() === 'available' && currentPhase !== 'idle') clearNotice();
    });
  });
  effect(() => {
    const version = readyNoticeVersion();
    const active = props.active(), ready = props.ready(), shown = sheetVisible();
    if (!version || !active || !ready || shown) return;
    untracked(() => {
      readyNoticeVersion.set(null);
      if (phase() !== 'ready') return;
      const restartable = client.canRestart();
      noticeKind.set('ready');
      notice.set({
        kind: 'success',
        icon: 'check',
        title: t('settings.nsh.about.clientUpdateReadyTitle'),
        description: restartable
          ? t('settings.nsh.about.clientUpdateReadyDescription', { version })
          : t('settings.nsh.about.clientUpdateReady'),
        action: restartable
          ? { label: t('updateDialog.actions.restartToUpdate'), onPress: () => { clearNotice(); void client.restart(); } }
          : { label: t('settings.nsh.about.clientUpdated'), onPress: () => { clearNotice(); } },
        dismiss: { label: t('updateDialog.actions.later'), onPress: () => { clearNotice(); } },
      });
    });
  });
  const ClientDialog = client.dialog;
  return <>
    <NativeToast testID="client-update-notice" message={notice()} active={props.active()} />
    <ClientDialog />
  </>;
}
