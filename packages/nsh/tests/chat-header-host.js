/** Isolated native header fixture. No credentials or production configuration. */
import { interactionConnection, requireInteractionScope } from './chat-interaction-fixture-scope.js';

export function createHost() {
  const saved = interactionConnection(`header-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}`, 'synthetic-header-lease');
  let requests = 0, failAnchor = false;
  return { call(name, input) {
    if (name === 'connection.list') return saved;
    if (name === 'navigation.anchor') {
      if (!input || Object.keys(input).join(',') !== 'id' || input.id !== 'chat-header-options') throw new Error('Unexpected header anchor');
      return failAnchor ? null : { origin: { x: 350, y: 68 }, size: { width: 32, height: 32 } };
    }
    if (name !== 'runtime.request' && name !== 'runtime.remoteRequest') throw new Error('Unexpected call');
    requireInteractionScope(input, saved.runtimeScope);
    if (input.method !== 'GET') throw new Error('Header fixture forbids writes');
    if (name === 'runtime.remoteRequest') {
      const { hubId, hostId, instanceId } = input.remoteTarget;
      if (hubId !== 'fixture-hub' || hostId !== 'fixture-remote' || instanceId !== 'fixture-instance') throw new Error('Unexpected target');
      const path = input.path;
      if (path === '/api/git/status?directory=%2Fremote%2Ftree&mode=light') return { status: 200, body: { current: 'remote/feature' } };
      if (path === '/api/git/worktrees?directory=%2Fremote%2Ftree') return { status: 200, body: [{ path: '/remote/tree', name: 'Remote tree' }] };
      if (path.startsWith('/api/session?directory=%2Fremote%2Ftree&parentID=ses_remote&')) return { status: 200, body: { data: [{ id: 'remote_child', title: 'Remote review', parentID: 'ses_remote' }] } };
      if (path === '/api/session/active') return { status: 200, body: { remote_child: { type: 'running' } } };
      if (path.startsWith('/api/session/ses_remote?')) return { status: 200, body: { data: { id: 'ses_remote' } } };
      return { status: 503, body: { error: 'Synthetic partial failure' } };
    }
    if (input.path === '/fixture/fail-anchor') { failAnchor = true; return { status: 200, body: true }; }
    if (input.path === '/fixture/request-count') return { status: 200, body: requests };
    requests++;
    const path = input.path;
    let body;
    if (path.startsWith('/api/session/ses_header/message?')) body = { data: [
      { id: 'assistant', type: 'assistant', tokens: { input: 500, output: 100, reasoning: 50, cache: { read: 50 } } },
      { id: 'user', type: 'user', model: { id: 'model', providerID: 'fixture' } },
    ], complete: true };
    else if (path.startsWith('/api/session/ses_header?')) body = { data: { id: 'ses_header', title: 'Authoritative title', model: { id: 'model', providerID: 'fixture' } } };
    else if (path.startsWith('/api/config/catalog/providers?')) body = { schemaVersion: 1, providers: [{ id: 'fixture', models: { model: { id: 'model', limit: { context: 1000 } } } }] };
    else if (path.startsWith('/api/git/status?')) body = { current: 'feature/header', files: [{ path: 'test.ts' }] };
    else if (path.startsWith('/api/git/worktrees?')) body = [{ path: '/workspace/header', name: 'main' }, { path: '/workspace/header/feature', name: 'feature tree' }];
    else if (path.startsWith('/api/session?') && path.includes('parentID=ses_header')) body = { data: [
      { id: 'ses_child', title: 'Review background job', parentID: 'ses_header', directory: '/workspace/header/feature/nested' },
      { id: 'ses_unrelated', title: 'Unrelated session', parentID: 'other' },
    ] };
    else throw new Error('Unexpected request');
    return { status: 200, body };
  } };
}
