import { createHost as createChatHost } from './host.js';

export function createHost(player) {
  const host = createChatHost();
  return {
    call(name, input) {
      if (name === 'runtime.request' && input.path === '/api/session/ses_1/generate' && input.method === 'POST') {
        return { status: 200, body: { data: { text: 'Verify the new title' } } };
      }
      if (name === 'runtime.stream' && input.key === 'chat') {
        const { key, expectedHost, ownerID } = input;
        setTimeout(() => {
          player.hostEvent('runtime.event', { key, expectedHost, ownerID, type: 'reconnected' });
          player.hostEvent('runtime.event', { key, expectedHost, ownerID, data: JSON.stringify({
            type: 'session.execution.succeeded', id: 'fixture-success', properties: { sessionID: 'ses_1' },
          }) });
        }, 450);
      }
      return host.call(name, input);
    },
  };
}
