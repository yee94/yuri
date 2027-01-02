import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createNetworkService } from './network/index.ts';
import { openDevicePolicies } from './permissions.ts';
import { startFeatures } from './features.ts';
import { deriveSpaceId } from './catalog/index.ts';

const sdk = process.env.YURI_TANDEM_SDK_PATH;
const nativeLibPath = process.env.YURI_TANDEM_NATIVE_LIB;

it.skipIf(!sdk || !nativeLibPath || !process.env.YURI_FOLIO_LIB_PATH || !process.env.YURI_FOLIO_SDK_PATH)(
  'YR01 publishes Folio with the loaded workspace policy on a relay-only cold start', async () => {
    const { TandemDirectoryServer } = await import(pathToFileURL(sdk!).href);
    const server = await TandemDirectoryServer.start({ host: '127.0.0.1', port: 0, nativeLibPath, allowSelfRegistration: true });
    const root = await mkdtemp(join(tmpdir(), 'folio-relay-'));
    const open = (name: string) => createNetworkService({ dataDir: join(root, name), appId: 'yuri', deviceName: name,
      sdkModulePath: sdk, nativeLibraryPath: nativeLibPath, policy: { allowRelay: false },
      profile: { directoryUrl: server.directoryUrl, issuerId: server.issuerId, enableDirectListen: false } });
    const a = open('a'), b = open('b');
    const cleanup: Array<() => void | Promise<void>> = [];
    const published: boolean[] = [];
    try {
      const accountId = 'relay-start';
      const { networkId } = await a.account.register({ accountId });
      await b.account.signIn({ accountId, networkId, requestId: 'join-b' });
      await a.account.approve({ joinRequestId: 'join-b', expectedEpoch: (await a.status()).membershipEpoch! });
      await b.account.claimDecision({ joinRequestId: 'join-b' });
      for (const [accounts, name] of [[a, 'a'], [b, 'b']] as const) {
        const net = accounts.requireNetwork();
        const dir = join(root, name);
        const policies = await openDevicePolicies(dir, net);
        cleanup.push(() => policies.close());
        const signal = new AbortController().signal;
        const features = await startFeatures({ ...policies.network, publish(service, metadata, handler) {
          if (service === 'folio') published.push(accounts.getRelayTransit());
          return policies.network.publish(service, metadata, handler);
        } }, dir, signal, policies, { accounts });
        cleanup.push(() => features.close());
        await net.flushPublications();
        if (accounts === b) {
          await net.syncService('folio');
          const result = await features.handle(new Request('http://local/api/yuri/swarm/sync/trigger', { method: 'POST', body: '{}' }), { principal: net.self, signal });
          expect(await result.json()).toMatchObject({ peersAttempted: 1, peersSucceeded: 1 });
        }
      }
      expect(published).toEqual([true, true]);
    } finally {
      for (const close of cleanup.reverse()) await close();
      await Promise.all([a.close(), b.close()]);
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000,
);

for (const handoff of [false, true]) it.skipIf(!sdk || !nativeLibPath || !process.env.YURI_FOLIO_LIB_PATH || !process.env.YURI_FOLIO_SDK_PATH)(
  handoff ? 'admits the designated successor of a revoked provisioning device only after full exchange' :
    'YR03 YR07 merges history before serving a mirror and relays a sealed offline turn to a new member', async () => {
    const { TandemDirectoryServer } = await import(pathToFileURL(sdk!).href);
    const server = await TandemDirectoryServer.start({ host: '127.0.0.1', port: 0, nativeLibPath, allowSelfRegistration: true });
    const root = await mkdtemp(join(tmpdir(), 'mirror-join-'));
    const cleanup: Array<() => Promise<void>> = [];
    const accountId = 'mirror-join';
    const open = (name: string) => {
      const accounts = createNetworkService({ dataDir: join(root, name), appId: 'yuri', deviceName: name,
        sdkModulePath: sdk, nativeLibraryPath: nativeLibPath,
        profile: { directoryUrl: server.directoryUrl, relayUrl: server.relayUrl, issuerId: server.issuerId, enableDirectListen: true } });
      cleanup.push(() => accounts.close());
      return accounts;
    };
    type Member = ReturnType<typeof open>;
    async function admit(approver: Member, member: Member, requestId: string) {
      const status = await approver.status();
      const pending = await member.account.signIn({ accountId, requestId, networkId: status.self!.networkId });
      expect(pending.state).toBe('pending');
      await approver.account.approve({ joinRequestId: requestId, expectedEpoch: status.membershipEpoch! });
      expect((await member.account.claimDecision({ joinRequestId: requestId })).state).toBe('active');
    }
    async function serve(accounts: Member, name: string, gate?: Promise<void>) {
      const net = accounts.getNetwork()!;
      const dir = join(root, name);
      const policies = await openDevicePolicies(dir, net);
      const ctrl = new AbortController();
      const feature = await startFeatures(policies.network, dir, ctrl.signal, policies, { accounts, catalog: {
        deviceName: name,
        listLocalProjects: async () => [{ id: `project-${name}`, path: `/repo/${name}`, label: name }],
        sessionSource: { async listSessionsPage() {
          await gate;
          return { items: [{ id: 'ses_same_native_id', directory: `/repo/${name}`, title: name, time: { created: 10, updated: 20 } }], nextCursor: null };
        }, async loadTranscriptPage({ nativeSessionId }) {
          return { messages: [{ info: { id: `turn-${name}`, role: 'assistant', finish: 'stop' },
            parts: [{ type: 'text', text: `sealed-${name}-${nativeSessionId}` }, { type: 'file', url: 'excluded' }] }], next: null };
        } },
      } });
      const close = async () => {
        if (ctrl.signal.aborted) return;
        ctrl.abort();
        await feature.close();
        policies.close();
      };
      cleanup.push(close);
      return { close, net, local: (path: string, body: object) => feature.handle(new Request(`http://local/api/yuri/swarm/${path}`, {
        ...(path === 'sync/status' ? { method: 'GET' } : { method: 'POST', body: JSON.stringify(body) }),
      }), { principal: net.self, signal: ctrl.signal }) };
    }
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const previous = process.env.YURI_MIRROR_HANDOFF;
    try {
      const a = open('A');
      if (handoff) {
        const provisioner = open('bootstrap');
        await provisioner.account.register({ accountId });
        await admit(provisioner, a, 'approve-a');
        await a.account.revoke({ targetDeviceId: provisioner.getNetwork()!.self.deviceId, expectedEpoch: 2 });
        const b = open('B');
        await admit(a, b, 'approve-b');
        const self = a.getNetwork()!.self;
        const key = `${deriveSpaceId(self)}:${self.deviceId}:${self.instanceId}`;
        process.env.YURI_MIRROR_HANDOFF = `${key}:3`;
        const stale = await serve(a, 'A');
        const second = await serve(b, 'B');
        await second.net.flushPublications();
        await stale.net.flushPublications();
        await stale.local('sync/trigger', {});
        expect(stale.net.list('catalog')).toHaveLength(0);
        await stale.close();
        process.env.YURI_MIRROR_HANDOFF = `${key}:4`;
        const first = await serve(a, 'A', gate);
        expect(first.net.list('catalog')).toHaveLength(0);
        release();
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline && (await second.net.syncService('catalog')).length < 2) await delay(150);
        for (const node of [first, second]) {
          expect(await (await node.local('sync/status', {})).json()).toMatchObject({ mirrorReady: true });
          const page = await (await node.local('catalog/page', { collection: 'sessions' })).json();
          expect(page.data.items.map((item: { title: string }) => item.title).sort()).toEqual(['A', 'B']);
        }
        return;
      }
      await a.account.register({ accountId });
      const first = await serve(a, 'A');
      const phone = open('phone');
      await admit(a, phone, 'join-phone');
      const client = phone.getNetwork()!;
      const read = async (node: typeof first, collection: string) => {
        const offer = (await client.syncService('catalog')).find(o => o.deviceId === node.net.self.deviceId);
        if (!offer) return null;
        expect(offer.metadata.mirrorReady).toBe(true);
        const res = await client.request([offer], new Request('http://mirror/page', { method: 'POST', body: JSON.stringify({ collection }) }));
        expect(res.status).toBe(200);
        const page = await res.json();
        expect(page.complete).toBe(true);
        return page.data.items.map((row: { title?: string; name?: string }) => row.title ?? row.name).sort();
      };
      const waitForPage = async (node: typeof first, expected: string[], initial = false) => {
        const deadline = Date.now() + 18000;
        let titles;
        do {
          titles = await read(node, 'sessions');
          if (titles && (initial || (titles.length >= expected.length && (await read(node, 'projects'))?.length >= expected.length))) break;
          await delay(150);
        } while (Date.now() < deadline);
        expect(titles).toEqual(expected);
        expect(await read(node, 'projects')).toEqual(expected);
      };
      await waitForPage(first, ['A'], true);
      const firstOffer = (await client.syncService('catalog')).find(o => o.deviceId === first.net.self.deviceId)!;
      const b = open('B');
      await admit(a, b, 'join-b');
      const second = await serve(b, 'B', gate);
      await second.net.flushPublications();
      expect((await second.local('catalog/page', { collection: 'projects' })).ok).toBe(true);
      expect(await read(second, 'sessions')).toBeNull();
      await second.net.syncService('folio');
      const triggered = await (await second.local('sync/trigger', {})).json();
      expect(triggered.mirrorReady).toBe(false);
      expect(triggered.state).not.toBe('synced');
      expect(await (await second.local('sync/status', {})).json()).toMatchObject({ state: 'syncing', mirrorReady: false });
      const added = await first.local('catalog/mutate', {
        action: 'registerSession', projectId: 'during-join', workspaceRef: '/repo/during-join',
        nativeSessionId: 'ses_during_join', title: 'D', projectName: 'D', activityUpdatedAt: 30, lastSettledTurn: 'turn-A',
      });
      expect(added.ok).toBe(true);
      const sid = (await added.json()).data.session.sid;
      async function expectReplica(node: typeof first) {
        const deadline = Date.now() + 5000;
        let row;
        do {
          const page = await (await node.local('catalog/page', { collection: 'sessions' })).json();
          expect(JSON.stringify(page)).not.toContain('sealed-A-');
          row = page.data.items.find((item: { sid: string }) => item.sid === sid);
          if (row?.hasReplica) break;
          if (row) await node.local('catalog/session/open', { sid, allowReplica: true });
          await delay(50);
        } while (Date.now() < deadline);
        expect(row?.hasReplica).toBe(true);
        const data = (await (await node.local('catalog/session/open', { sid, allowReplica: true })).json()).data;
        expect(data).toMatchObject({ readOnly: true, executionAvailable: false, bodyCoverage: { complete: true, coveredThroughTurn: 'turn-A' },
          page: [{ id: 'turn-A', text: 'sealed-A-ses_during_join' }] });
        expect(data.liveState).toBeUndefined();
        expect(JSON.stringify(data)).not.toContain('excluded');
      }
      release();
      await waitForPage(second, ['A', 'B', 'D'], true);
      expect(await (await second.local('sync/status', {})).json()).toMatchObject({ mirrorReady: true });
      await waitForPage(first, ['A', 'B', 'D']);
      await expectReplica(second);
      const deadline = Date.now() + 5000;
      let refreshed;
      do {
        refreshed = (await client.syncService('catalog')).find(o => o.deviceId === first.net.self.deviceId);
        if (refreshed && refreshed.revision !== firstOffer.revision) break;
        await delay(100);
      } while (Date.now() < deadline);
      expect(refreshed?.id).toBe(firstOffer.id);
      expect(refreshed?.revision).not.toBe(firstOffer.revision);
      await first.close();
      await a.close();
      await expectReplica(second);
      const c = open('C');
      await admit(b, c, 'join-c');
      await second.close();
      await b.close();
      const third = await serve(c, 'C');
      await third.net.flushPublications();
      await third.local('sync/trigger', {});
      expect(await read(third, 'sessions')).toBeNull();
      const restored = open('B');
      await restored.ready();
      const restarted = await serve(restored, 'B');
      await waitForPage(third, ['A', 'B', 'C', 'D'], true);
      await waitForPage(restarted, ['A', 'B', 'C', 'D']);
      await expectReplica(restarted);
      await expectReplica(third);
    } finally {
      if (previous === undefined) delete process.env.YURI_MIRROR_HANDOFF;
      else process.env.YURI_MIRROR_HANDOFF = previous;
      release();
      for (const close of cleanup.reverse()) await close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 80000);
