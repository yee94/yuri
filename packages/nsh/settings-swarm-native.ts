import { mobileSwarmAuthorizedAccountKey } from './mobile-swarm-home';
import { native } from './runtime';
import { getNativeSwarmTransport, refreshSwarmStatus, swarmStatus } from './state';
import { swarmAccountAction } from './swarm-bridge';
import { asRecord, type SettingsRequestLane } from './settings-protocol';
import { nativeTrafficEntries } from './settings-swarm-core';

/** On standalone phones the local Tandem bridge owns both the account and network counters. */
export function nativeAccountLane(active: () => boolean): SettingsRequestLane | undefined {
  const transport = getNativeSwarmTransport();
  const account = mobileSwarmAuthorizedAccountKey(swarmStatus());
  if (!transport || !account) return undefined;
  const current = () => active() && transport === getNativeSwarmTransport() && account === mobileSwarmAuthorizedAccountKey(swarmStatus());
  return { current, async request(path, method = 'GET', body) {
    if (!current()) throw new Error('settings_operation_stale');
    if (method === 'GET') {
      switch (path) {
        case '/api/yuri/swarm/status': return refreshSwarmStatus();
        case '/api/yuri/swarm/account/pending': return swarmAccountAction('listPending');
        case '/api/yuri/swarm/traffic?sample=1': return native('swarm.observe', { sample: true });
        case '/api/yuri/swarm/traffic?local=1':
        case '/api/yuri/swarm/traffic': return { entries: nativeTrafficEntries(await native('swarm.observe', {})) };
      }
    }
    if (method === 'POST') {
      for (const action of ['approve', 'reject', 'revoke', 'createLoginTicket', 'signOut'] as const) {
        if (path === `/api/yuri/swarm/account/${action}`) return swarmAccountAction(action, asRecord(body));
      }
    }
    throw Object.assign(new Error('unavailable'), { status: 404 });
  } };
}
