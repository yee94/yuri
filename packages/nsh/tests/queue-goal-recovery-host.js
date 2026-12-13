import { createHost as createBase } from './goal-tasks-chat-host.js';
import { requireInteractionScope } from './chat-interaction-fixture-scope.js';

/** Isolated production-App recovery fixture. No network, model or filesystem operations. */
export function createHost(options = {}, player) {
  const base = createBase(), scope = base.call('connection.list').runtimeScope;
  const session = '/api/session/ses_1', query = '?directory=%2Fworkspace%2Fproject';
  const file = { uri: 'attachment://queued-fixture', name: 'queued.txt', mime: 'text/plain' };
  const wireFile = { uri: file.uri, name: file.name };
  let items = [
    { id: 'q-recover', sessionID: 'ses_1', type: 'user', delivery: 'queue', payload: { text: 'Recover queued input', files: [file] } },
    { id: 'q-remove', sessionID: 'ses_1', type: 'user', delivery: 'queue', payload: { text: 'Remove queued input' } },
    { id: 'q-steer', sessionID: 'ses_1', type: 'user', delivery: 'queue', payload: { text: 'Steer queued input' } },
  ];
  let deletes = 0, removals = 0, steers = 0, prompts = 0, promoted;
  const firstSession = { id: 'ses_first', title: 'First session fixture', directory: '/workspace/project', time: { updated: 6000 } };
  let firstMessage;
  const ok = body => ({ status: 200, body });
  const receipt = () => `QUEUE_RECOVERY delete=${deletes} remove=${removals} steer=${steers} prompt=${prompts}`;
  return { call(name, input = {}) {
    if (options.promoteSteer && name === 'runtime.stream' && input.key === 'chat') {
      const result = base.call(name, input);
      setTimeout(() => player.hostEvent('runtime.event', { key: input.key, ownerID: input.ownerID, expectedHost: scope, type: 'reconnected' }), 0);
      return result;
    }
    if (name !== 'runtime.request') return base.call(name, input);
    requireInteractionScope(input, scope);
    const { path, method = 'GET', body } = input;
    if (options.firstSend) {
      if (path === '/api/session' && method === 'POST') return new Promise(resolve => setTimeout(() => resolve(ok({ data: firstSession })), 1200));
      if ((path === '/api/session/ses_first' || path === `/api/session/ses_first${query}`) && method === 'GET') return ok({ data: firstSession });
      if (path === `/api/session/ses_first/message${query}&limit=20&order=desc`) return ok({ data: firstMessage ? [firstMessage] : [], cursor: { next: null }, complete: true });
      if (path.startsWith('/api/session/ses_first/message/') && method === 'GET') {
        return firstMessage && path === `/api/session/ses_first/message/${firstMessage.id}${query}` ? ok(firstMessage) : { status: 404, body: {} };
      }
      if (path === `/api/session/ses_first/inbox${query}` || path === `/api/session/ses_first/form${query}`) return ok({ data: [] });
      if (path === `/api/session/ses_first/model${query}` && method === 'POST') { firstSession.model = body.model; return ok({}); }
      if (path === `/api/session/ses_first/agent${query}` && method === 'POST') { firstSession.agent = body.agent; return ok({}); }
      if (path === `/api/session/ses_first/prompt${query}` && method === 'POST') {
        if (firstMessage || body.delivery !== 'steer') throw new Error('Unexpected first prompt dispatch');
        firstMessage = { id: body.id, type: 'user', time: { created: 6500 }, content: [{ type: 'text', text: body.text }] };
        return ok({ id: body.id, sessionID: firstSession.id, type: 'user', delivery: 'steer', payload: { text: body.text } });
      }
      if (path === `/api/rpc/opencode.goal/get?location%5Bdirectory%5D=%2Fworkspace%2Fproject` && method === 'POST' && body?.input?.sessionID === firstSession.id) return ok({ output: null });
      if (path === `/api/git/check${query}`) return ok({ isGitRepository: false });
      if (path === '/api/magic-prompts') return ok({ version: 1, overrides: {} });
    }
    if (path === `${session}/inbox${query}` && method === 'GET') return ok({ data: items.map(item => ({ ...item })) });
    if (promoted && path === `${session}/message${query}&limit=20&order=desc` && method === 'GET') {
      const response = base.call(name, input);
      return ok({ ...response.body, data: [promoted, ...response.body.data] });
    }
    if (path === `${session}/message/q-recover${query}` && method === 'GET') return { status: 404, body: {} };
    if (path === `${session}/inbox/q-recover${query}` && method === 'DELETE') {
      deletes++;
      if (!items.some(item => item.id === 'q-recover')) return { status: 404, body: { message: 'Already removed' } };
      items = items.filter(item => item.id !== 'q-recover');
      return { status: 503, body: { message: 'Synthetic lost cancellation acknowledgement' } };
    }
    if (path === `${session}/inbox/q-remove${query}` && method === 'DELETE') {
      removals++;
      if (removals === 1) return { status: 503, body: { message: 'Synthetic cancellation unavailable' } };
      items = items.filter(item => item.id !== 'q-remove'); return { status: 204, body: null };
    }
    if (path === `${session}/inbox/q-steer${query}` && method === 'PATCH') {
      if (JSON.stringify(body) !== JSON.stringify({ delivery: 'steer' })) throw new Error('Unexpected steer payload');
      steers++; items = items.map(item => item.id === 'q-steer' ? { ...item, delivery: 'steer' } : item);
      if (options.promoteSteer) setTimeout(() => {
        const item = items.find(item => item.id === 'q-steer');
        if (!item) return;
        promoted = { id: item.id, type: 'user', time: { created: 4000 }, content: [{ type: 'text', text: item.payload.text }] };
        items = items.filter(entry => entry !== item);
        player.hostEvent('runtime.event', { key: 'global', expectedHost: scope,
          data: JSON.stringify({ type: 'session.inbox.delivered', data: { sessionID: item.sessionID, inboxID: item.id }, location: { directory: '/workspace/project' } }) });
      }, 1800);
      return { status: 204, body: null };
    }
    if (path === `${session}/prompt${query}` && method === 'POST') {
      if (options.queueAdmission) {
        const expected = `${'Long queue preview '.repeat(12)}\nSecond authored line`;
        if (body.delivery !== 'queue' || body.text !== expected || typeof body.id !== 'string') throw new Error('Unexpected queued prompt');
        return new Promise(resolve => setTimeout(() => {
          if (options.queueAdmission === 'reject') { resolve({ status: 422, body: { message: 'Fixture rejected prompt' } }); return; }
          const item = { id: body.id, sessionID: 'ses_1', type: 'user', delivery: 'queue', payload: { text: body.text } };
          items = [...items, item];
          resolve(ok(item));
        }, 1500));
      }
      if (items.some(item => item.id === 'q-recover') || body?.text !== 'Recover queued input' || body.delivery !== 'queue'
        || typeof body.id !== 'string' || JSON.stringify(body.files) !== JSON.stringify([wireFile])
        || Object.keys(body).sort().join(',') !== 'delivery,files,id,text') throw new Error('Unsafe queue recovery dispatch');
      if (items.some(item => item.id === body.id)) throw new Error('Duplicate queue recovery admission');
      prompts++;
      const item = { id: body.id, sessionID: 'ses_1', type: 'user', delivery: 'queue', payload: { text: body.text, files: body.files } };
      items = [...items, item]; return ok(item);
    }
    const response = base.call(name, input);
    if (method === 'GET' && path.startsWith('/api/git/status?')) return { ...response, body: { ...response.body, current: `${response.body.current} ${receipt()}` } };
    return response;
  } };
}
