import { createHost as createTranscriptHost } from '../transcript-host.js';
import { createHost as createDraftHost } from '../new-session-host.js';

export function createHost(player) {
  const base = createTranscriptHost();
  const draft = createDraftHost(base.call('connection.list', {}).runtimeScope);
  let capture, sent, contact, settingsReads = 0;
  return { call(name, input) {
    if (name === 'runtime.request' && input.path === '/api/voice/settings') {
      if (++settingsReads === 1) return { status: 503, body: {} };
      return { status: 200, body: { sttProvider: 'openai-compatible', dictationEnabled: true } };
    }
    if (name === 'speech.prepare') return { provider: 'browser', mode: 'final', visible: false };
    if (name === 'speech.stop' || name === 'speech.release') return true;
    if (name === 'voiceRecognition.capabilities') return { providers: ['openai-compatible'], maximumSeconds: 60, maximumBytes: 1920000, streaming: true };
    if (name === 'voiceRecognition.start') {
      if (capture || input.provider !== 'openai-compatible' || input.streaming !== true || input.expectedHost?.hostID !== 'fixture') throw new Error('invalid fixture capture');
      capture = { owner: input.owner, revision: input.revision };
      player.hostEvent('voiceRecognition.partial', { ...capture, text: '先总结' });
      return { ...capture, provider: input.provider };
    }
    if (name === 'voiceRecognition.finish') {
      if (capture?.owner !== input.owner || capture.revision !== input.revision) throw new Error('invalid fixture finish');
      return { text: '先总结今天的改动。' };
    }
    if (name === 'voiceRecognition.cancel') { if (capture?.owner === input.owner) capture = undefined; return true; }
    if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_draft_1/prompt?')) {
      const { prompts } = draft.call('runtime.request', { path: '/__fixture/new-session/stats', method: 'GET' }).body;
      if (prompts.length || input.body.text !== '先总结今天的改动。') throw new Error('unexpected first voice prompt');
      return draft.call(name, input);
    }
    if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_draft_1/message?')) {
      const { prompts } = draft.call('runtime.request', { path: '/__fixture/new-session/stats', method: 'GET' }).body;
      if (prompts.length) return { status: 200, body: { data: [
        { id: 'new-voice-ack', parentID: prompts[0].id, type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'First voice prompt accepted' }] },
        { id: prompts[0].id, type: 'user', content: [{ type: 'text', text: prompts[0].text }] },
      ], cursor: { next: null } } };
    }
    if (name === 'runtime.request' && ((input.path === '/api/session' && input.method === 'POST') || input.path.startsWith('/api/session/ses_draft_1'))) return draft.call(name, input);
    if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_1/prompt?')) {
      if (sent || input.body.text !== '先总结今天的改动。') throw new Error('unexpected fixture prompt');
      sent = { id: input.body.id, type: 'user', time: { created: Date.now() }, content: [{ type: 'text', text: input.body.text }] };
      return { status: 200, body: { id: input.body.id, sessionID: 'ses_1', type: 'user', delivery: input.body.delivery } };
    }
    if (name === 'runtime.request' && sent && input.path.startsWith('/api/session/ses_1/message?')) {
      const prior = base.call(name, input);
      return { ...prior, body: { ...prior.body, data: [{ id: 'voice-ack', parentID: sent.id, type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'Voice prompt accepted' }] }, sent, ...prior.body.data] } };
    }
    if (name === 'runtime.request' && input.path === '/api/yuri/assistants/bot_1/messages' && input.method === 'POST') {
      if (contact || input.body.parts[0]?.text !== '先总结今天的改动。') throw new Error('unexpected fixture contact message');
      contact = { id: input.body.messageID, type: 'user', role: 'user', createdAt: Date.now(), parts: input.body.parts };
      return { status: 200, body: { admitted: true, messageID: contact.id } };
    }
    if (name === 'runtime.request' && contact && input.path === '/api/yuri/assistants/bot_1/contact/messages?limit=30') {
      return { status: 200, body: { messages: [contact, { id: 'contact-voice-ack', type: 'assistant', role: 'assistant', createdAt: Date.now(), parts: [{ type: 'text', text: 'Voice contact accepted' }] }], nextCursor: null, complete: true, generation: 1, revision: 2 } };
    }
    return base.call(name, input);
  } };
}
