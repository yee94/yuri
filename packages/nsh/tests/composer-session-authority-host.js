import { createHost as createChatHost } from './host.js';

export function createHost(player) {
  const host = createChatHost();
  let loadMetadata;
  let startCompaction;
  return {
    call(name, input) {
      const result = host.call(name, input);
      if (name === 'runtime.stream' && input.key === 'chat') {
        const { key, expectedHost, ownerID } = input;
        const envelope = { key, expectedHost, ownerID };
        startCompaction = () => {
          player.hostEvent('runtime.event', { ...envelope, type: 'reconnected' });
          player.hostEvent('runtime.event', { ...envelope, data: JSON.stringify({ type: 'session.compaction.started', data: { sessionID: 'ses_1', inputID: 'compact-fixture', reason: 'auto' } }) });
        };
      }
      if (name === 'runtime.request' && /^\/api\/session\/ses_1\?/.test(input.path)) {
        loadMetadata ??= new Promise(resolve => setTimeout(() => {
          resolve(result);
          setTimeout(() => startCompaction?.(), 300);
        }, 2800));
        return loadMetadata;
      }
      return result;
    },
  };
}
