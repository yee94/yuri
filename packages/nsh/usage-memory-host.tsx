import { computed } from 'nsh';
import { app, getNativeSwarmTransport, getSwarmServiceRouter, swarmStatus } from './state';
import { mobileSwarmAuthorizedAccountKey } from './mobile-swarm-home';
import { readCachedMobileSwarmCatalogSnapshot, fetchMobileSwarmCatalogSnapshot, buildMobileVerifiedDeviceNames } from './mobile-swarm-client';
import { buildSwarmSessionChatTarget, projectSwarmCatalogForDesktop, type SwarmDesktopProjection } from './swarm-catalog-client';
import { mobileMemoryRequest } from './usage-memory-runtime';
import { UsageMemory } from './usage-memory';
import type { Source } from './usage-memory-core';
import type { DesktopSwarmCatalogController } from './desktop-swarm-controller';
import type { SettingsRequest } from './settings-protocol';
import type { ChatTarget } from './model';

function remoteTarget(projection: SwarmDesktopProjection, ref: Source) {
  for (const { entry, orderedRows } of projection.remoteProjects) {
    const row = orderedRows.find(r => r.id === (ref.catalogSid || ref.sid));
    if (row) return buildSwarmSessionChatTarget({ entry, row });
  }
}

function localProject(id: string) {
  const root = app.sessions().find(s => s.projectID === id)?.directory;
  return app.projects().find(p => p.id === id || p.path === id || p.path === root)?.name;
}

export function DesktopMemory(props: {
  active: boolean; account: string; catalog: DesktopSwarmCatalogController; send: SettingsRequest; onOpen: (target: ChatTarget) => void;
}) {
  const target = (ref: Source): ChatTarget | undefined => {
    const remote = remoteTarget(props.catalog.projection(), ref);
    if (remote) return remote;
    const session = app.sessions().find(s => s.id === ref.sid);
    return session ? { ...session, kind: 'session' } : undefined;
  };
  return <UsageMemory active={props.active} send={props.send}
    projectName={id => localProject(id) ?? props.catalog.snapshot().projects.find(p => p.projectId === id)?.name ?? id}
    sourceTitle={ref => target(ref)?.title ?? ''}
    openSource={async ref => {
      const chat = target(ref);
      if (!chat || props.catalog.accountScopeKey() !== props.account) return false;
      props.onOpen(chat);
      return true;
    }} />;
}

export function MobileMemory(props: { active: boolean }) {
  const account = computed(() => mobileSwarmAuthorizedAccountKey(swarmStatus()));
  return <Each of={account() ? [account()!] : []} key={id => id}>{id => {
    const send = mobileMemoryRequest(id());
    const deps = () => ({ status: swarmStatus(), router: getSwarmServiceRouter(), transport: getNativeSwarmTransport()?.transport ?? null, startWatch: getNativeSwarmTransport()?.startWatch });
    const cache = computed(() => readCachedMobileSwarmCatalogSnapshot(deps()));
    return <UsageMemory active={props.active} send={send}
      projectName={key => cache()?.projects.find(p => p.projectId === key)?.name ?? key}
      sourceTitle={ref => cache()?.sessions.find(s => s.sid === (ref.catalogSid || ref.sid))?.title ?? ''}
      openSource={async ref => {
        const current = id();
        let snapshot = cache();
        if (!snapshot?.sessions.some(s => s.sid === (ref.catalogSid || ref.sid))) snapshot = await fetchMobileSwarmCatalogSnapshot(deps());
        const { openChat } = await import('./app-navigation');
        if (!props.active || current !== account() || !snapshot.active) return false;
        const status = swarmStatus();
        const target = remoteTarget(projectSwarmCatalogForDesktop({ ...snapshot, status, verifiedDeviceNames: buildMobileVerifiedDeviceNames(status), localProjects: [], localSessions: [] }), ref);
        if (!target) return false;
        openChat(target);
        return true;
      }} />;
  }}</Each>;
}
