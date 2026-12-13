import { createHost as createBase } from './host.js';

export function createHost() {
  const base = createBase();
  let referenceHistoryRequested = false;
  let sentReference;
  return { call(name, input) {
    if (name === 'runtime.request' && input.path.startsWith('/api/fs/find?')) {
      return { status: 200, body: { location: { directory: '/workspace/project' }, data: input.path.includes('type=directory') ? [] : [{ path: 'src/native.ts', type: 'file' }] } };
    }
    if (name === 'runtime.request' && input.path.startsWith('/api/skill?')) return { status: 200, body: { data: [] } };
    if (name === 'runtime.request' && input.path.startsWith('/api/session?')) return { status: 200, body: { data: [{ id: 'ses_reference', title: 'Previous conversation', directory: '/workspace/other' }], cursor: {} } };
    if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_reference/message')) {
      referenceHistoryRequested = true;
      return { status: 503, body: { message: 'Referenced history unavailable' } };
    }
    if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_1/prompt')) {
      const sessionReference = input.body.text.startsWith('Read @Previous conversation');
      const reference = sessionReference ? JSON.parse(input.body.text.split('\n').at(-1))[0] : undefined;
      const valid = sessionReference
        ? !referenceHistoryRequested && !input.body.files?.length && !input.body.agents?.length && !input.body.skills?.length &&
          reference?.id === 'ses_reference' && reference.title === 'Previous conversation' && reference.directory === '/workspace/other' && reference.messages?.length === 0
        : input.body.files?.[0]?.uri === 'file:///workspace/project/src/native.ts' && input.body.text.includes('@src/native.ts');
      if (!valid) {
        return { status: 400, body: { message: 'Confirmed reference missing from production prompt' } };
      }
      if (sessionReference) sentReference = { id: input.body.id, type: 'user', text: input.body.text };
    }
    if (name === 'runtime.request' && input.path.startsWith('/api/session/ses_1/message')) {
      const response = base.call(name, input);
      // Give the transcript enough scroll range to dismiss the editor by dragging.
      const history = { id: 'msg_00', type: 'assistant', content: [{ type: 'text', text: 'Reference history. '.repeat(240) }] };
      return { ...response, body: { ...response.body, data: [...response.body.data, sentReference ?? history] } };
    }
    return base.call(name, input);
  } };
}
