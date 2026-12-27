import { createHost as createNewSessionHost } from './new-session-production-host.js';

const local = 'fixture-project';
const first = 'remote-project';
const second = 'remote-project-second';

export function createHost(player) {
  const base = createNewSessionHost();
  const streams = new Map();
  const layout = order => ({ hubId: 'hub-fixture', order, collapsed: { [local]: true, [first]: true, [second]: true } });
  let hubProjectLayout = layout([second, local, first]);
  let projectSortOrder = 'manual';
  let update = -1;
  const projectOrderActivity = { since: 100, byId: {} };
  return { call(name, input) {
    if (name === 'runtime.stream' && (input.path === '/api/global/event' || input.path === '/api/yuri/events')) {
      const envelope = { key: input.key, expectedHost: input.expectedHost };
      streams.set(input.key, envelope);
      if (input.path === '/api/global/event') setTimeout(() => player.hostEvent('runtime.event', { ...envelope, type: 'reconnected' }), 10);
    }
    if (name === 'runtime.stop') streams.delete(input.key);
    if (name === 'runtime.request' && input.path === '/api/config/settings' && input.method === 'PUT' && input.body?.promoteProjects) {
      const activity = input.body.promoteProjects.activity;
      if (activity[first] !== 200 || Object.keys(activity).length !== 1) throw new Error('Unexpected project promotion');
      projectOrderActivity.byId = activity;
      hubProjectLayout = layout([first, ...hubProjectLayout.order.filter(id => id !== first)]);
      return { status: 200, body: { hubProjectLayout, projectOrderActivity } };
    }
    const result = base.call(name, input);
    if (update >= 0 && input.remoteTarget && input.path?.startsWith('/api/session?')) result.body.data[0].time.updated = 200;
    if (name !== 'runtime.request') return result;
    if (input.path === '/api/hosts') {
      const project = result.body.projects[0];
      return { ...result, body: { ...result.body, projects: [project, { ...project, id: second, remoteProjectId: 'original-second', path: '/fixture/second', label: 'Alpha remote project' }] } };
    }
    if (input.path === '/api/config/settings') return { ...result, body: {
      ...result.body, hubProjectLayout, projectSortOrder, projectOrderActivity,
      projects: result.body.projects.map(project => ({ ...project, path: '/z/local' })),
    } };
    if (input.path === '/__fixture/new-session-production/audit') {
      update++;
      if (update === 1) {
        hubProjectLayout = layout([local, first, second]);
        projectOrderActivity.since = 300;
        projectOrderActivity.byId = {};
      }
      if (update === 2) projectSortOrder = 'a-z';
      if (update === 4) {
        if (!streams.has('global')) throw new Error('Switcher did not subscribe to Hub events');
        projectSortOrder = 'z-a';
      }
      for (const stream of streams.values()) {
        player.hostEvent('runtime.event', { ...stream, data: JSON.stringify({ directory: 'global', payload: {
          type: 'yuri:project-order-changed', properties: { occurredAt: update },
        } }) });
      }
      return { ...result, body: { ...result.body, switcher: update === 3 } };
    }
    if (input.path === '/api/yuri/session-index') return { status: 200, body: { available: true, directories: [] } };
    return result;
  } };
}
