import { expect, test } from 'vitest';
import { sessionWorkEvent } from './session-work-events.js';

test('forwards scoped lifecycle information and excludes transcript and command content', () => {
  expect(sessionWorkEvent({ directory: '/project', payload: { type: 'session.text.delta', data: { text: 'fixture' } } })).toBeNull();
  expect(sessionWorkEvent({ directory: 'global', payload: { type: 'session.created.1', data: { sessionID: 'child', parentID: 'parent', title: 'Child', location: { directory: '/project' } } } })).toEqual({
    type: 'session.created', directory: '/project', properties: { info: { id: 'child', parentID: 'parent', title: 'Child', directory: '/project' } },
  });
  expect(sessionWorkEvent({ directory: '/project', payload: { type: 'shell.created', data: { info: { id: 'shell', status: 'running', command: 'fixture command', metadata: { sessionID: 'child', private: true }, time: { started: 12 } } } } })).toEqual({
    type: 'shell.created', directory: '/project', properties: { info: { id: 'shell', status: 'running', metadata: { sessionID: 'child' }, time: { started: 12 } } },
  });
  expect(sessionWorkEvent({ payload: { type: 'session.status', data: { sessionID: 'child', status: { type: 'retry', message: 'fixture error' } } } })).toMatchObject({
    type: 'session.status', properties: { sessionID: 'child', status: 'retry' },
  });
  expect(sessionWorkEvent({ payload: { type: 'session.execution.started', created: 123, data: { sessionID: 'child' } } })).toMatchObject({ created: 123 });
});
