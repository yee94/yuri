import { signal } from 'nsh';
import { eventFrom, sessionWorkLifecycleEvent, text } from './model';
import { bindRemoteRequest, invalidateActiveSessionRead, observeRemoteEvents } from './runtime';
import type { RemoteRuntimeTarget, RuntimeScope } from './runtime-scope';
import { createSessionWork, emptySessionWork } from './session-work';

// All visible chats on one peer share its active membership and parent chains.
// Their existing status reads and Hub event stream supply the data. Shell inventory
// remains directory-scoped and never enumerates the peer's other locations.
const peers = new Map<string, ReturnType<typeof openPeerWork>>();

function openPeerWork(scope: RuntimeScope, remote: RemoteRuntimeTarget) {
  const snapshot = signal(emptySessionWork);
  let live = true;
  const work = createSessionWork({
    current: () => live, request: bindRemoteRequest(scope, remote), publish: snapshot.set, chatOwnsStatusReads: true,
    invalidateActiveRead: () => invalidateActiveSessionRead(scope, remote),
  });
  const stop = observeRemoteEvents(scope, remote, {
    onConnected: work.enableLiveEvents,
    onEvent: ({ payload, directory }) => {
      if (!live || !/^(?:session\.(?:execution\.|step\.started|retry\.scheduled|status|idle|error|created|updated|moved)|yuri:session-(?:work|status))/.test(text(payload.type))) return;
      const event = eventFrom('global', payload, directory ?? '');
      if (!event) return;
      const status = sessionWorkLifecycleEvent(event);
      if (!status.type.startsWith('shell.')) work.event(status);
    },
  });
  return { snapshot, readActive: work.readActive, users: 0, close() { live = false; stop(); work.dispose(); } };
}

export function acquireRemoteSessionWork(scope: RuntimeScope, remote: RemoteRuntimeTarget) {
  const key = JSON.stringify([scope.hostID, scope.lease, remote.hubId, remote.hostId, remote.instanceId, remote.scopeGeneration]);
  const peer = peers.get(key) ?? openPeerWork(scope, remote);
  if (peer.users === 0) peers.set(key, peer);
  peer.users++;
  return {
    snapshot: peer.snapshot,
    readActive: peer.readActive,
    release() {
      if (--peer.users) return;
      peers.delete(key);
      peer.close();
    },
  };
}
