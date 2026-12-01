import { createHost as createChatHost } from './host.js';

export function createHost(player) {
  const host = createChatHost();
  return {
    call(name, input) {
      const result = host.call(name, input);
      if (name !== 'runtime.stream' || input.key !== 'chat') return result;
      const emit = payload => player.hostEvent('runtime.event', payload);
      const send = (type, properties) => emit({
        key: 'global', expectedHost: input.expectedHost,
        data: JSON.stringify({ type, properties }),
      });
      setTimeout(() => {
        const { key, expectedHost, ownerID } = input;
        emit({ key, expectedHost, ownerID, type: 'reconnected' });
        send('session.execution.succeeded', { sessionID: 'ses_1' });
      }, 200);
      setTimeout(() => send('session.updated', {
        info: { id: 'ses_1', title: 'Generated conversation title', time: { updated: 10 } },
        directory: '/workspace/project',
      }), 900);
      return result;
    },
  };
}
