import { effect, locale, openUrl, signal, Storage, untracked } from 'nsh';
import { AlertDialog } from 'nsh/base';
import { checkForPackage, checkForUpdate, downloadPackage, runningPackage, shellInfo, type AppUpdate, type PackageUpdate } from 'nsh/updater';
import { language, t } from './i18n';
import { AboutUpdateSheet } from './settings-about-update-view';
import type { ToastMessage } from './error-notice';

type Offer = { kind: 'package'; update: PackageUpdate } | { kind: 'installer'; update: AppUpdate };
type Channel = 'stable' | 'beta';
const preference = 'yuri.clientUpdate.channel';
const channel = signal<Channel | null>(null);
const phase = signal<'idle' | 'checking' | 'downloading' | 'ready' | 'current' | 'checkFailed' | 'downloadFailed'>('idle');
const offer = signal<Offer | null>(null);
const progress = signal<number | undefined>(undefined);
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

  async function check(next: Channel): Promise<Offer | null> {
    const options = { channel: next === 'beta' ? next : undefined, locale: language() === 'system' ? locale() : language() };
    const pkg = shell?.packages ? await checkForPackage(options) : null;
    if (pkg) return { kind: 'package', update: pkg };
    const app = await checkForUpdate(options);
    return app ? { kind: 'installer', update: app } : null;
  }

  async function refresh(changeChannel?: Channel) {
    if (busy() || phase() === 'ready' || !active()) return;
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
      else if (!changeChannel && !found && active()) notify({ kind: 'success', title: t('settings.yuri.about.toast.latestVersion') });
    } catch {
      phase.set('checkFailed');
      if (active()) notify({ kind: 'error', title: t('settings.yuri.about.toast.checkFailed') });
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
      currentVersion={runningPackage()?.version ?? shell?.version ?? undefined} version={selected()?.update.version} notes={selected()?.update.notes}
      busy={phase() === 'downloading'} status={phase() === 'downloadFailed' ? undefined : status()} progress={progress()}
      progressID="about-client-progress" error={phase() === 'downloadFailed' ? status() : undefined}
      action={selected() && phase() !== 'downloading' && phase() !== 'ready' ? {
        label: t(selected()?.kind === 'package' ? 'updateDialog.actions.applyOtaNow' : 'settings.yuri.about.actions.update'),
        testID: 'about-client-confirm', press: () => { const found = selected(); if (found) void apply(found); },
      } : undefined} />;
  };
  return { channel, busy, phase, status, offer, showUnsupported, actionLabel, dialog, pressUpdate,
    changeChannel: (enabled: boolean) => refresh(enabled ? 'beta' : 'stable') };
}
