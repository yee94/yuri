import { host, signal } from 'nsh';
import type { DownloadSnapshot } from './task-center-local-core';
import { checkForPackage, checkForUpdate, downloadPackage, downloadUpdate, installAndRestart, installOnQuit, restartToPackage, runningPackage, shellInfo, type AppUpdate, type PackageUpdate } from 'nsh/updater';
import { compareRelease, type ReleaseChannel } from './settings-about-release';

export type ClientUpdateOffer = { kind: 'package'; update: PackageUpdate } | { kind: 'installer'; update: AppUpdate };
type Progress = (event: { received: number; total?: number | null }) => void;

let checkedInstaller: AppUpdate | null = null;
let checkedPackage: PackageUpdate | null = null;
let working = false;
const hostDownload = signal<DownloadSnapshot | null>(null);
export const hostDownloadSnapshot = () => hostDownload();
let prepared: { id: string; offer: ClientUpdateOffer; expiresAt: number } | null = null;

export const desktopHostUpdateBusy = () => working || (prepared !== null && prepared.expiresAt > Date.now());

/**
 * NSH's `AppUpdate.shell` compares versions with `version_at_least`, which strips `-beta.N`
 * prerelease suffixes and falsely marks newer same-core releases (e.g. `0.4.0-beta.60` ->
 * `0.4.0-beta.66` or `0.4.0`) as already covered by the running OTA package. Re-check with
 * full release ordering so only redundant same/older installer prompts are suppressed.
 * Without a running OTA package nothing covers the offer on desktop (the installed app is the code).
 */
export function installerCoveredByRunningPackage(appUpdate: { version: string; shell?: boolean }): boolean {
  if (!appUpdate.shell) return false;
  const running = runningPackage()?.version;
  if (!running) return host.params?.desktop !== true;
  try {
    return compareRelease(running, appUpdate.version) >= 0;
  } catch {
    return true;
  }
}

export async function checkClientInstaller(options: Parameters<typeof checkForUpdate>[0]) {
  return checkedInstaller = await checkForUpdate(options);
}

export async function checkClientPackage(options: Parameters<typeof checkForPackage>[0]) {
  return checkedPackage = await checkForPackage(options);
}

const appOptions = (channel: ReleaseChannel, locale?: string) => ({ channel: channel === 'beta' ? channel : undefined, locale });
function packageOptions(channel: ReleaseChannel, locale?: string) {
  const betaUrl = (host.params?.updaterChannels as { beta?: unknown } | undefined)?.beta;
  return channel === 'beta' && typeof betaUrl === 'string' && betaUrl.startsWith('https://')
    ? { url: betaUrl, locale } : { locale };
}

function releaseOf(offer: ClientUpdateOffer, channel: ReleaseChannel) {
  const version = offer.update.version;
  const current = (offer.kind === 'package' ? runningPackage()?.version : null) ?? shellInfo()?.version;
  const rollback = channel === 'stable' && !!current?.includes('-') && compareRelease(version, current) < 0;
  return {
    version, rollback, restartRequired: true, releaseNotes: offer.update.notes ?? null,
    ...(offer.kind === 'package'
      ? { kind: 'ota' as const, build: offer.update.build }
      : { kind: 'installer' as const, artifact: offer.update.url }),
  };
}

function sameRelease(actual: ReturnType<typeof releaseOf>, expected: Record<string, unknown>) {
  return actual.version === expected.version && actual.kind === expected.kind && actual.rollback === expected.rollback
    && (actual.kind === 'ota' ? actual.build === expected.build : actual.artifact === expected.artifact);
}

async function checkInstaller(channel: ReleaseChannel, locale?: string, forHost = false): Promise<ClientUpdateOffer | null> {
  const update = await checkClientInstaller(appOptions(channel, locale));
  if (!update?.canInstall) return null;
  if (forHost) {
    // A running OTA can match the installer version while the Host still runs an older shell.
    const installed = shellInfo()?.version;
    if (installed && compareRelease(update.version, installed) > 0) return { kind: 'installer', update };
  }
  return installerCoveredByRunningPackage(update) ? null : { kind: 'installer', update };
}

async function checkPackage(channel: ReleaseChannel, locale?: string): Promise<ClientUpdateOffer | null> {
  const update = await checkClientPackage(packageOptions(channel, locale));
  return update ? { kind: 'package', update } : null;
}

const download = (offer: ClientUpdateOffer, onProgress?: Progress) =>
  offer.kind === 'installer' ? downloadUpdate(onProgress) : downloadPackage(onProgress);
export async function restartDesktopUpdate(offer: ClientUpdateOffer) {
  if (host.params?.platform !== 'windows') return offer.kind === 'installer' ? installAndRestart() : restartToPackage();
  // Stage while the Gateway is alive. The Windows runner stops it before swapping directories.
  if (offer.kind === 'installer') {
    const { Application } = await import('nsh/desktop');
    await installOnQuit();
    Application.restart();
  }
  // A successful restart terminates this runtime. Bound only the exit handshake.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('desktop_update_did_not_restart')), 15_000);
    });
    if (offer.kind === 'installer') await stalled;
    else await Promise.race([restartToPackage(), stalled]);
    throw new Error('desktop_update_did_not_restart');
  } finally {
    clearTimeout(timer);
  }
}

// NSH downloads the result of its last check. A remote check can displace a local offer.
export async function restoreDesktopClientOffer(offer: ClientUpdateOffer, channel: ReleaseChannel, locale?: string) {
  if (offer.kind === 'installer' ? checkedInstaller === offer.update : checkedPackage === offer.update) return false;
  const latest = await (offer.kind === 'installer' ? checkInstaller(channel, locale) : checkPackage(channel, locale));
  if (!latest || !sameRelease(releaseOf(latest, channel), releaseOf(offer, channel))) throw new Error('desktop_update_offer_changed');
  return true;
}

export function observeDesktopHostUpdates(localBusy: () => boolean) {
  return host.on('desktop.hostUpdate.request', async value => {
    const request = value as Record<string, unknown>;
    if (typeof request?.id !== 'string' || typeof request.generation !== 'number' || typeof request.dispatchBy !== 'number') return;
    const { id, generation, method, operationId, channel } = request;
    const reply = (result: Record<string, unknown>) => host.call('desktop.hostUpdate.reply', { id, generation, ...result });
    try {
      if (Date.now() > request.dispatchBy) throw new Error('desktop_update_request_expired');
      if (method === 'desktopUpdateCancel') {
        if (prepared?.id === operationId) prepared = null;
        await reply({ ok: true });
        return;
      }
      if (method === 'desktopUpdateRestart') {
        if (working || !prepared || prepared.id !== operationId || prepared.expiresAt <= Date.now()) throw new Error('desktop_update_not_prepared');
        const { offer } = prepared;
        prepared = null;
        working = true;
        try { await restartDesktopUpdate(offer); } finally { working = false; }
        throw new Error('desktop_update_did_not_restart');
      }
      if (desktopHostUpdateBusy() || localBusy() || (channel !== 'stable' && channel !== 'beta')) throw new Error('desktop_updater_busy');
      working = true;
      try {
        if (method === 'desktopUpdateInspect') {
          const offer = await checkInstaller(channel, undefined, true).catch(async error => {
            const fallback = await checkPackage(channel);
            if (!fallback) throw error;
            return fallback;
          }) ?? await checkPackage(channel);
          await reply({ ok: true, release: offer ? releaseOf(offer, channel) : null });
          return;
        }
        if (method !== 'desktopUpdateDownload' || typeof operationId !== 'string' || !request.release || typeof request.release !== 'object') throw new Error('invalid_desktop_update');
        const expected = request.release as Record<string, unknown>;
        const offer = await (expected.kind === 'installer' ? checkInstaller(channel, undefined, true) : checkPackage(channel));
        if (!offer || !sameRelease(releaseOf(offer, channel), expected)) throw new Error('desktop_update_offer_changed');
        let lastProgress = -1;
        const version = offer.update.version;
        hostDownload.set({ phase: 'downloading', version });
        try {
          await download(offer, ({ received, total }) => {
            if (!total || total <= 0) return;
            const progress = Math.min(100, Math.floor(received * 100 / total));
            if (progress <= lastProgress) return;
            lastProgress = progress;
            hostDownload.set({ phase: 'downloading', version, percent: progress });
            void reply({ progress }).catch(() => {});
          });
          hostDownload.set({ phase: 'ready', version });
        } catch (error) {
          hostDownload.set({ phase: 'downloadFailed', version });
          throw error;
        }
        prepared = { id: operationId, offer, expiresAt: Date.now() + 30_000 };
        try { await reply({ ok: true }); } catch (error) { prepared = null; throw error; }
      } finally {
        working = false;
      }
    } catch {
      await reply({ ok: false }).catch(() => {});
    }
  });
}
