import { createHost as createChatHost } from './host.js';

export function createHost() {
  const host = createChatHost();
  return {
    call(name, input) {
      const result = host.call(name, input);
      if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_1?')) {
        result.body.data.parentID = 'ses_parent';
      }
      if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_1/message')) {
        Object.assign(result.body.data[0], { agent: 'explore', providerID: 'fixture', modelID: 'second-model' });
      }
      return result;
    },
  };
}
