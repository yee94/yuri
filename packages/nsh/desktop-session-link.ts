import { findDeepLinkSession, type SessionLink } from './deep-links';
import { desktopHostPool, runWithHostRuntime } from './desktop-host-pool';
import { desktopOpenSession, getDesktopWindowState, listDesktopWindowIds, runWithDesktopWindowState, type DesktopWindowState } from './desktop-state';
import { getDesktopWindowRef } from './desktop-window-manager';
import { t } from './i18n';

export async function openDesktopSessionLink(
  link: SessionLink, window: DesktopWindowState, current: () => boolean, source: 'external' | 'markdown',
) {
  const selectedID = desktopHostPool.selectedConnectionId();
  const candidates = [window.windowId, ...listDesktopWindowIds().filter(id => id !== window.windowId)];
  const hosts = new Set<string>();
  const probes = candidates.flatMap(windowId => {
    const targetWindow = getDesktopWindowState(windowId);
    if (!targetWindow) return [];
    const hostID = targetWindow.boundConnectionId() ?? selectedID;
    if (!hostID || hosts.has(hostID)) return [];
    const targetRuntime = desktopHostPool.get(hostID);
    const scope = targetRuntime?.captureHostOperation();
    if (!targetRuntime || !scope?.current()) return [];
    hosts.add(hostID);
    const stillOwns = () => current() && scope.current()
      && getDesktopWindowState(windowId) === targetWindow
      && (targetWindow.boundConnectionId() ?? desktopHostPool.selectedConnectionId()) === hostID;
    return [findDeepLinkSession(link, { current: stillOwns, request: scope.request }, source === 'external' ? targetRuntime.sessions() : []).then(session =>
      session ? { session, targetWindow, targetRuntime, stillOwns } : null)];
  });
  const results = await Promise.allSettled(probes);
  if (!current()) return;
  const hits = results.flatMap(result => result.status === 'fulfilled' && result.value?.stillOwns() ? [result.value] : []);
  if (hits.length !== 1) {
    runWithDesktopWindowState(window, () => window.showToast(t('sessions.toast.linkUnavailable'), 'error'));
    return;
  }
  const { session, targetWindow, targetRuntime } = hits[0];
  const ref = getDesktopWindowRef(targetWindow.windowId);
  ref?.show();
  ref?.focus();
  runWithDesktopWindowState(targetWindow, () => runWithHostRuntime(targetRuntime, () => desktopOpenSession(session)));
}
