import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createNetworkService } from '../network/index.ts';
import { openDevicePolicies } from '../permissions.ts';
import { createReplica } from '../replica/index.ts';
import { createMonitor } from './index.ts';
import type { SwarmTrafficResponse } from './types.ts';

const sdk = process.env.YURI_TANDEM_SDK_PATH;
const nativeLibPath = process.env.YURI_TANDEM_NATIVE_LIB;
const folioSdkPath = process.env.YURI_FOLIO_SDK_PATH;
const folioLibPath = process.env.YURI_FOLIO_LIB_PATH;

it.skipIf(!sdk || !nativeLibPath || !folioSdkPath || !folioLibPath)(
  'YR10 correlates two independent Folio sources with verified Tandem streams in an anonymous export', async () => {
    const { TandemDirectoryServer } = await import(pathToFileURL(sdk!).href);
    const root = await mkdtemp(join(tmpdir(), 'swarm-diagnostic-'));
    const cleanup: Array<() => void | Promise<void>> = [];
    try {
      const server = await TandemDirectoryServer.start({ host: '127.0.0.1', port: 0, nativeLibPath, allowSelfRegistration: true });
      cleanup.push(() => server.close());
      const accountId = 'diagnostic-fixture';
      async function member(name: string, owner?: ReturnType<typeof createNetworkService>) {
        const dataDir = join(root, name);
        const accounts = createNetworkService({ dataDir, sdkModulePath: sdk, nativeLibraryPath: nativeLibPath,
          profile: { issuerId: server.issuerId, directoryUrl: server.directoryUrl }, policy: { preloadServices: ['folio'] } });
        cleanup.push(() => accounts.close());
        if (owner) {
          const { self, membershipEpoch } = await owner.status();
          const pending = await accounts.account.signIn({ accountId, networkId: self!.networkId, requestId: `join-${name}` });
          const joinRequestId = pending.joinRequest!.requestId;
          await owner.account.approve({ joinRequestId, expectedEpoch: membershipEpoch! });
          await accounts.account.claimDecision({ joinRequestId });
        } else await accounts.account.register({ accountId });
        const policies = await openDevicePolicies(dataDir, accounts.requireNetwork());
        cleanup.push(() => policies.close());
        const network = policies.network;
        // Sources may answer reads but do not initiate outbound replication in this fixture.
        const replica = await createReplica({ dataDir, network: owner ? { ...network, list: () => [] } : network,
          folioSdkPath, folioLibPath, syncIntervalMs: 0, authorizePeer: () => true });
        cleanup.push(() => replica.close());
        await accounts.requireNetwork().flushPublications();
        return { accounts, network, replica, dataDir };
      }
      const reader = await member('reader');
      const first = await member('first', reader.accounts);
      const second = await member('second', reader.accounts);
      await first.replica.write('usage', [{ key: 'private-key-1', value: 'secret-value-1' }]);
      await second.replica.write('catalog', [{ key: 'private-key-2', value: 'secret-value-2' }]);
      const { network, dataDir, accounts, replica } = reader;
      await network.syncService!('folio');
      const monitor = await createMonitor({ network, dataDir, accounts, replica });
      cleanup.push(() => monitor.close());
      let finish!: () => void;
      const terminal = new Promise<void>(resolve => { finish = resolve; });
      cleanup.push(replica.onDiagnostic!(event => {
        monitor.recordReplicaProgress(event);
        if (event.state === 'completed' || event.state === 'failed') finish();
      }));
      const result = await replica.sync();
      expect(result.pulledOps).toBe(2);
      expect(replica.get('usage', 'private-key-1')).toEqual(['secret-value-1']);
      expect(replica.get('catalog', 'private-key-2')).toEqual(['secret-value-2']);
      await terminal;
      const response = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic?export=1'),
        { principal: network.self, signal: new AbortController().signal });
      expect(response.status).toBe(200);
      const report = await response.json() as SwarmTrafficResponse;
      const steps = report.timeline!.filter(step => step.state === 'applied' && step.stream && step.attempt);
      expect(new Set(steps.map(step => step.source)).size).toBe(2);
      const routes = report.entries.flatMap(entry => entry.routes ?? []);
      for (const step of steps) {
        expect(routes.some(segment => segment.stream === step.stream && segment.attempt === step.attempt)).toBe(true);
      }
      const serialized = JSON.stringify(report);
      for (const forbidden of [accountId, first.network.self.deviceId, second.network.self.deviceId, 'private-key', 'secret-value']) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      for (const close of cleanup.reverse()) await close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000,
);
