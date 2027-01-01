import { computed } from 'nsh';
import { app, getNativeSwarmTransport, getSwarmServiceRouter, swarmStatus } from './state';
import { mobileSwarmAuthorizedAccountKey } from './mobile-swarm-home';
import { readCachedMobileSwarmCatalogSnapshot, lookupMobileSession, buildMobileVerifiedDeviceNames } from './mobile-swarm-client';
import { buildSwarmSessionChatTarget, linkedSessionTarget, projectSwarmCatalogForDesktop, type SwarmDesktopProjection } from './swarm-catalog-client';
import { mobileMemoryRequest } from './usage-memory-runtime';
import { UsageMemory } from './usage-memory';
import { estimateMemoryBackfillCount, type MemoryBackfillDays, type Source } from './usage-memory-core';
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

export function mobileMemoryAccountKey(): string | null {
  return mobileSwarmAuthorizedAccountKey(swarmStatus()) || null;
}

export function createDesktopMemorySourceBridge(options: {
  active: () => boolean;
  account: () => string;
  catalog?: DesktopSwarmCatalogController;
  send: () => SettingsRequest | null;
  onOpen: (target: ChatTarget) => void;
}) {
  const target = (ref: Source): ChatTarget | undefined => {
    const catalog = options.catalog;
    if (catalog) {
      const remote = remoteTarget(catalog.projection(), ref);
      if (remote) return remote;
      if (ref.catalogSid) {
        const writer = catalog.snapshot().sessions.find(row => row.sid === ref.catalogSid)?.writer;
        const self = catalog.status().self;
        if (!writer || writer.deviceId !== self?.deviceId || writer.gatewayId !== self.instanceId) return;
      }
    }
    const session = app.sessions().find(s => s.id === ref.sid);
    return session ? { ...session, kind: 'session' } : undefined;
  };
  return {
    projectName: (id: string) =>
      localProject(id) ?? options.catalog?.snapshot().projects.find(p => p.projectId === id)?.name ?? id,
    sourceTitle: (ref: Source) => target(ref)?.title ?? '',
    openSource: async (ref: Source) => {
      const account = options.account();
      const send = options.send();
      const sid = ref.catalogSid || ref.sid;
      let chat = target(ref);
      if (!chat && send && options.catalog) {
        chat = linkedSessionTarget(await send('/api/yuri/swarm/catalog/lookup', 'POST', { sid }), sid, options.catalog.status());
      }
      if (!chat || !options.active()) return false;
      if (options.catalog && (!account || options.catalog.accountScopeKey() !== account)) return false;
      options.onOpen(chat);
      return true;
    },
  };
}

export function createMobileMemorySourceBridge(options: {
  active: () => boolean;
  account: () => string | null;
}) {
  const deps = () => ({
    status: swarmStatus(),
    router: getSwarmServiceRouter(),
    transport: getNativeSwarmTransport()?.transport ?? null,
    startWatch: getNativeSwarmTransport()?.startWatch,
  });
  const cache = computed(() => readCachedMobileSwarmCatalogSnapshot(deps()));
  return {
    projectName: (key: string) => cache()?.projects.find(p => p.projectId === key)?.name ?? key,
    sourceTitle: (ref: Source) => cache()?.sessions.find(s => s.sid === (ref.catalogSid || ref.sid))?.title ?? '',
    lookupTitles: (sids: string[]) => {
      const expected = options.account();
      return lookupMobileSession(deps(), sids, () => options.active() && Boolean(expected) && mobileMemoryAccountKey() === expected);
    },
    openSource: async (ref: Source) => {
      const current = options.account();
      if (!current) return false;
      const snapshot = cache(), sid = ref.catalogSid || ref.sid;
      const valid = () => options.active() && current === mobileMemoryAccountKey();
      const { openChat } = await import('./app-navigation');
      if (!valid()) return false;
      const status = swarmStatus();
      const cached = snapshot?.active && remoteTarget(
        projectSwarmCatalogForDesktop({
          ...snapshot,
          status,
          verifiedDeviceNames: buildMobileVerifiedDeviceNames(status),
          localProjects: [],
          localSessions: [],
        }),
        ref,
      );
      const target = cached || linkedSessionTarget(await lookupMobileSession(deps(), sid, valid), sid, status);
      if (!target || !valid()) return false;
      openChat(target);
      return true;
    },
  };
}

export function DesktopMemory(props: {
  active: boolean;
  account: string;
  catalog: DesktopSwarmCatalogController;
  send: SettingsRequest;
  onOpen: (target: ChatTarget) => void;
  onOpenSettings?: () => void;
  onOpenProviders?: () => void;
  width?: number;
  refreshTrigger?: () => number;
}) {
  const bridge = createDesktopMemorySourceBridge({
    active: () => props.active,
    account: () => props.account,
    catalog: props.catalog,
    send: () => props.send,
    onOpen: props.onOpen,
  });
  return (
    <UsageMemory
      active={props.active}
      send={props.send}
      sourceKey={props.account}
      surface="desktop"
      width={props.width}
      refreshTrigger={props.refreshTrigger}
      onOpenSettings={props.onOpenSettings}
      onOpenProviders={props.onOpenProviders}
      estimateSessions={(days: MemoryBackfillDays) =>
        estimateMemoryBackfillCount({
          days,
          snapshot: props.catalog.snapshot(),
          self: props.catalog.status().self,
        })
      }
      projectName={bridge.projectName}
      sourceTitle={bridge.sourceTitle}
      lookupTitles={sids => props.send('/api/yuri/swarm/catalog/lookup', 'POST', { sids })}
      openSource={bridge.openSource}
    />
  );
}

export function MobileMemory(props: { active: boolean; refreshTrigger?: () => number; onOpenSettings?: () => void; onOpenProviders?: () => void }) {
  const account = computed(() => mobileMemoryAccountKey());
  return (
    <Each of={account() ? [account()!] : []} key={id => id}>
      {id => {
        const send = mobileMemoryRequest(id());
        const bridge = createMobileMemorySourceBridge({
          active: () => props.active,
          account: () => id(),
        });
        return (
          <UsageMemory
            active={props.active}
            send={send}
            sourceKey={id()}
            surface="mobile"
            refreshTrigger={props.refreshTrigger}
            onOpenSettings={props.onOpenSettings}
            onOpenProviders={props.onOpenProviders}
            projectName={bridge.projectName}
            sourceTitle={bridge.sourceTitle}
            lookupTitles={bridge.lookupTitles}
            openSource={bridge.openSource}
          />
        );
      }}
    </Each>
  );
}
