import { effect, locale, openUrl, signal, Storage, untracked } from 'nsh';
import { AlertDialog } from 'nsh/base';
import { checkForPackage, checkForUpdate, downloadPackage, runningPackage, shellInfo, type AppUpdate, type PackageUpdate } from 'nsh/updater';
import { language, t } from './i18n';
import { readReleaseNotes } from './settings-about-release';
import { AboutUpdateSheet } from './settings-about-update-view';
import { NativeToast, type ToastMessage } from './error-notice';

type Offer = { kind: 'package'; update: PackageUpdate } | { kind: 'installer'; update: AppUpdate };
type Channel = 'stable' | 'beta';
const preference = 'yuri.clientUpdate.channel';
const channel = signal<Channel | null>(null);
const phase = signal<'idle' | 'checking' | 'downloading' | 'ready' | 'current' | 'checkFailed' | 'downloadFailed'>('idle');
const offer = signal<Offer | null>(null);
const progress = signal<number | undefined>(undefined);
/** Display-only CHANGELOG fallback for signed manifests published without notes. */
const releaseNotes = signal<{ key: string; notes: string | null } | null>(null);
let reading: Promise<Channel> | undefined;

export function createSettingsClientUpdate(active: () => boolean, notify: (message: ToastMessage) => void, fixture = false) {
  const shell = fixture ? null : shellInfo();
  const supported = !!shell?.version;
  const open = signal(false), showUnsupported = signal(false);
  const busy = () => phase() === 'checking' || phase() === 'downloading';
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
          if (active()) accepted = (await AlertDialog.show({ title: t('settings.yuri.about.betaUpdates.rollback.title'),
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
      if (rollback && found && active()) { open.set(true); await apply(found); }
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
        open.set(false);
        phase.set('idle');
        return;
      }
      await downloadPackage(({ received, total }) => {
        if (total && total > 0) progress.set(Math.min(100, received * 100 / total));
      });
      phase.set('ready');
    } catch { phase.set('downloadFailed'); }
  }

  async function pressUpdate() {
    if (!active()) return;
    if (offer() && phase() !== 'checking') open.set(true);
    else await refresh();
  }

  const status = () => {
    switch (phase()) {
      case 'checking': return t('settings.yuri.about.state.checking');
      case 'current': return t('settings.yuri.about.state.upToDate');
      case 'downloading': return t('updateDialog.status.downloading');
      case 'ready': return t('settings.nsh.about.clientUpdateReady');
      case 'checkFailed': return t('settings.yuri.about.toast.checkFailed');
      case 'downloadFailed': return t('updateDialog.error.updateFailed');
      default: return undefined;
    }
  };

  const actionLabel = () => {
    const selected = offer();
    if (phase() === 'checking') return t('settings.yuri.about.state.checking');
    if (phase() === 'ready') return t('updateDialog.actions.openMobileUpdate');
    if (selected) return t(selected.kind === 'installer' ? 'settings.yuri.about.actions.installNativeToVersion' : 'settings.yuri.about.actions.applyOtaToVersion', { version: selected.update.version });
    return t('settings.yuri.about.actions.checkForUpdates');
  };
  const dialog = () => {
    const selected = () => offer();
    return <AboutUpdateSheet open={open() && active()} onClose={() => open.set(false)} title={t('updateDialog.header.updateAvailable')}
      currentVersion={runningVersion()} version={selected()?.update.version} notes={selected()?.update.notes || fallbackNotes()}
      busy={phase() === 'downloading'} status={phase() === 'downloadFailed' ? undefined : status()} progress={progress()}
      progressID="about-client-progress" error={phase() === 'downloadFailed' ? status() : undefined}
      action={selected() && phase() !== 'downloading' && phase() !== 'ready' ? {
        label: t(selected()?.kind === 'package' ? 'updateDialog.actions.applyOtaNow' : 'settings.yuri.about.actions.update'),
        testID: 'about-client-confirm', press: () => { const found = selected(); if (found) void apply(found); },
      } : undefined} />;
  };
  async function checkSilently() {
    await refresh(undefined, true);
    return phase() === 'idle' ? offer() : null;
  }
  function updateNow() {
    const found = offer();
    if (!found || !active() || busy() || phase() === 'ready') return;
    open.set(true);
    void apply(found);
  }
  return { channel, busy, phase, status, offer, showUnsupported, actionLabel, dialog, pressUpdate, checkSilently, updateNow,
    changeChannel: (enabled: boolean) => refresh(enabled ? 'beta' : 'stable') };
}

const dismissedVersionKey = 'yuri.clientUpdate.dismissedVersion';
let launchChecked = false;

/** One silent check per process launch; the notice only offers what the About page would offer. */
export function NativeClientUpdateNotice(props: { active: () => boolean; ready: () => boolean }) {
  const notice = signal<ToastMessage | null>(null);
  const client = createSettingsClientUpdate(props.active, () => {});
  async function announce() {
    const found = await client.checkSilently();
    if (!found || !props.active()) return;
    const version = found.update.version;
    const dismissed = await Storage.getItem(dismissedVersionKey).catch(() => null);
    if (dismissed === version || client.offer() !== found || !props.active()) return;
    notice.set({
      kind: 'info',
      icon: 'download',
      title: t('mobileUpdate.toast.available.title'),
      description: t('mobileUpdate.ota.toast.available.description', { version }),
      action: { label: t('settings.yuri.about.actions.update'), onPress: () => client.updateNow() },
      dismiss: { label: t('mobileUpdate.toast.actions.dismiss'), onPress: () => {
        notice.set(null);
        void Storage.setItem(dismissedVersionKey, version).catch(() => {});
      } },
    });
  }
  effect(() => {
    if (launchChecked || !props.active() || !props.ready()) return;
    launchChecked = true;
    untracked(() => { void announce(); });
  });
  return <>
    <NativeToast testID="client-update-notice" message={notice()} active={props.active()} />
    {client.dialog()}
  </>;
}
