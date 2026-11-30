import { effect, locale, openUrl, signal, Storage, Text, untracked, type ViewRef } from 'nsh';
import { AlertDialog, Button, Progress } from 'nsh/base';
import { checkForPackage, checkForUpdate, downloadPackage, runningPackage, shellInfo, type AppUpdate, type PackageUpdate } from 'nsh/updater';
import { language, t } from './i18n';
import { settingsAction, SettingsGroup, SettingsRow, SettingsToggleRow, SettingsValue } from './settings-controls';
import { SettingsTarget } from './settings-target';

type Offer = { kind: 'package'; update: PackageUpdate } | { kind: 'installer'; update: AppUpdate };
type Channel = 'stable' | 'beta';
const preference = 'yuri.clientUpdate.channel';
const channel = signal<Channel | null>(null);
const phase = signal<'idle' | 'checking' | 'downloading' | 'ready' | 'current' | 'checkFailed' | 'downloadFailed'>('idle');
const offer = signal<Offer | null>(null);
const progress = signal<number | undefined>(undefined);
const confirming = signal(false);
let reading: Promise<void> | undefined;

export function SettingsClientUpdate(props: { target?: string; onReveal: (node: ViewRef) => void; active: () => boolean; fixture?: boolean }) {
  const shell = props.fixture ? null : shellInfo();
  const supported = !!shell?.version;
  const busy = () => confirming() || phase() === 'checking' || phase() === 'downloading';
  effect(() => {
    if (!supported || !props.active()) return;
    untracked(() => {
      if (channel() || reading) return;
      reading = Storage.getItem(preference).then(value => {
        channel.set(value === 'beta' || value == null && shell?.version?.includes('-beta.') ? 'beta' : 'stable');
      }).catch(() => { phase.set('checkFailed'); }).finally(() => { reading = undefined; });
    });
  });

  async function check(next: Channel): Promise<Offer | null> {
    const options = { channel: next === 'beta' ? next : undefined, locale: language() === 'system' ? locale() : language() };
    const pkg = shell?.packages ? await checkForPackage(options) : null;
    if (pkg) return { kind: 'package', update: pkg };
    const app = await checkForUpdate(options);
    return app ? { kind: 'installer', update: app } : null;
  }

  async function refresh(next = channel() ?? 'stable', changeChannel = false) {
    if (reading || busy() || phase() === 'ready' || !props.active()) return;
    phase.set('checking');
    offer.set(null);
    const previous = channel();
    const save = async (value: Channel) => {
      await Storage.setItem(preference, value);
      channel.set(value);
    };
    try {
      if (changeChannel || previous === null) await save(next);
      const found = await check(next);
      const rollback = changeChannel && next === 'stable' && (runningPackage()?.version ?? shell?.version)?.includes('-beta.') && found?.kind === 'package';
      if (rollback) {
        if (!props.active()) { await save(previous ?? 'beta'); phase.set('idle'); return; }
        const result = await AlertDialog.show({ title: t('settings.yuri.about.betaUpdates.rollback.title'),
          description: t('settings.yuri.about.betaUpdates.rollback.description', { version: found.update.version }),
          actions: [{ id: 'cancel', label: t('settings.yuri.about.betaUpdates.rollback.actions.cancel'), role: 'cancel' },
            { id: 'confirm', label: t('settings.yuri.about.betaUpdates.rollback.actions.confirm') }] });
        if (result.action !== 'confirm' || !props.active()) { await save(previous ?? 'beta'); phase.set('idle'); return; }
      }
      offer.set(found);
      phase.set(found ? 'idle' : 'current');
      if (rollback && found && props.active()) await apply(found);
    } catch { phase.set('checkFailed'); }
  }

  async function apply(selected: Offer) {
    if (busy() || phase() === 'ready' || offer() !== selected || !props.active()) return;
    phase.set('downloading');
    progress.set(undefined);
    try {
      if (selected.kind === 'installer') {
        if (!/^https:\/\//i.test(selected.update.url) || !(await openUrl(selected.update.url)).opened) throw new Error('installer_unavailable');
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
    if (busy() || !props.active()) return;
    const selected = offer();
    if (!selected) { await refresh(); return; }
    confirming.set(true);
    try {
      const result = await AlertDialog.show({
        title: t('updateDialog.header.updateAvailable'),
        description: [selected.update.version, selected.update.notes].filter(Boolean).join('\n\n'),
        actions: [{ id: 'later', label: t('updateDialog.actions.later'), role: 'cancel' },
          { id: 'confirm', label: t(selected.kind === 'package' ? 'updateDialog.actions.applyOtaNow' : 'settings.yuri.about.actions.update') }],
      });
      confirming.set(false);
      if (result.action === 'confirm') await apply(selected);
    } catch { phase.set('downloadFailed'); }
    finally { confirming.set(false); }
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

  return <SettingsGroup>
    <SettingsTarget id="about.check-updates" target={props.target} onReveal={props.onReveal}>
      <If when={supported} else={<SettingsRow label={t('settings.yuri.about.field.clientVersion')} footer={
        <Text testID="about-client-unsupported" class="text-xs text-muted-foreground">{t('settings.nsh.about.clientUnsupported')}</Text>
      } />}>
        <SettingsRow label={t('settings.yuri.about.field.clientVersion')} description={status()}>
          <Button testID={offer() ? 'about-client-apply' : 'about-client-check'} class={settingsAction} disabled={busy() || phase() === 'ready' || !props.active()} onPress={() => { void pressUpdate(); }}>
            <Text class="text-foreground">{offer()
              ? t(offer()?.kind === 'installer' ? 'settings.yuri.about.actions.installNativeToVersion' : 'settings.yuri.about.actions.applyOtaToVersion', { version: offer()?.update.version ?? '' })
              : t('settings.yuri.about.actions.checkForUpdates')}</Text>
          </Button>
        </SettingsRow>
        <If when={phase() === 'downloading' && offer()?.kind === 'package'}>
          <SettingsRow separated layout="stacked"><Progress testID="about-client-progress" value={progress()} indeterminate={progress() === undefined} accessibilityLabel={t('updateDialog.status.downloading')} trackClass="h-1 overflow-hidden rounded-full bg-border" indicatorClass={progress() === undefined ? 'h-full w-1/3 rounded-full bg-foreground' : 'h-full rounded-full bg-foreground'} /></SettingsRow>
        </If>
      </If>
    </SettingsTarget>
    <SettingsTarget id="about.beta-updates" target={props.target} onReveal={props.onReveal}>
      <If when={supported} else={<SettingsRow label={t('settings.yuri.about.betaUpdates.label')} separated><SettingsValue>{t('settings.yuri.about.state.unknown')}</SettingsValue></SettingsRow>}>
        <SettingsToggleRow label={t('settings.yuri.about.betaUpdates.label')} description={t('settings.yuri.about.betaUpdates.description')} separated checked={channel() === 'beta'} disabled={channel() === null || busy() || phase() === 'ready' || !props.active()} onChange={enabled => { void refresh(enabled ? 'beta' : 'stable', true); }} />
      </If>
    </SettingsTarget>
  </SettingsGroup>;
}
