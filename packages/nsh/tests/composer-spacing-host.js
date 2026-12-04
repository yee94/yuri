import { speechDefaults } from '../../ui/src/lib/voice/speechSettings.ts';
import { createHost as createChatHost } from './host.js';

export function createHost() {
  const host = createChatHost();
  return {
    ...host,
    call(name, input) {
      if (name === 'runtime.request' && input.path === '/api/voice/settings') {
        return { status: 200, body: { ...speechDefaults, dictationEnabled: true } };
      }
      return host.call(name, input);
    },
  };
}
