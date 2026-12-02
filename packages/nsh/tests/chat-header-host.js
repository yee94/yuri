/** Isolated native header fixture. No credentials or production configuration. */
import { interactionConnection, requireInteractionScope } from './chat-interaction-fixture-scope.js';

const quotaWindow = (label, usedPercent) => ({ label, usedPercent, remainingPercent: 100 - usedPercent, resetAt: null });
const alpha = quotaWindow('Weekly', 8), beta = quotaWindow('Weekly', 16), total = quotaWindow('Total', 31);
const magpieProvider = (id, providerName, usage) => ({ providerId: `magpie:neutral:${id}`, sourceId: 'neutral', source: 'magpie', upstreamProviderId: id, providerName, configured: true, ok: true, fetchedAt: 1, usage });
const cursor = magpieProvider('cursor', 'Cursor · Fixture', {
  windows: { 'Pro · Weekly': alpha, 'Pro · Weekly (2.1)': beta, 'Pro · Total': total },
  accounts: [
    { name: 'Pro', user: 'Account Alpha', windows: { '0:Weekly': alpha } },
    { name: 'Pro', user: 'Account Beta', windows: { '0:Weekly': beta, '1:Total': total }, error: 'Account diagnostic' },
  ],
});
export function createHost({ cursorRequiresRefresh = false } = {}) {
  const saved = interactionConnection(`header-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}`, 'synthetic-header-lease');
  let requests = 0, refreshes = 0, failAnchor = false;
  return { call(name, input) {
    if (name === 'connection.list') return saved;
    if (name === 'navigation.anchor') {
      if (!input || Object.keys(input).join(',') !== 'id' || !['chat-header-metadata', 'chat-header-options'].includes(input.id)) throw new Error('Unexpected header anchor');
      return failAnchor ? null : { origin: { x: 350, y: 68 }, size: { width: 32, height: 32 } };
    }
    if (name !== 'runtime.request') throw new Error('Unexpected call');
    requireInteractionScope(input, saved.runtimeScope);
    if (input.method !== 'GET') throw new Error('Header fixture forbids writes');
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
    else if (path.startsWith('/api/git/status?')) body = { current: 'feature/header' };
    else if (path === '/api/config/settings') body = { usageProviderOrder: [cursor.providerId] };
    else if (path === '/api/quota/providers') return { status: 500, body: { error: 'Unable to read OpenCode credentials' } };
    else if (path.startsWith('/api/quota/magpie?')) {
      const refreshing = path.endsWith('&refresh=1');
      if (refreshing) refreshes++;
      const cursorResult = cursorRequiresRefresh && !refreshing
        ? { ...cursor, usage: { windows: { 'Pro · Weekly': alpha }, accounts: cursor.usage.accounts.slice(0, 1) } }
        : refreshes > 1
          ? { ...cursor, usage: { ...cursor.usage, windows: { ...cursor.usage.windows, 'Pro · Weekly (2.1)': quotaWindow('Weekly', 24) } } }
          : cursor;
      body = { incomplete: true, sources: [{ id: 'neutral', name: 'Fixture', results: [
        magpieProvider('codex', 'Codex · Fixture', { windows: { weekly: quotaWindow('Weekly', 42) } }),
        { ...cursorResult, ok: false, error: 'Provider diagnostic' },
        magpieProvider('unlimited', 'Unlimited · Fixture', { windows: { limit: { valueLabel: '∞' } } }),
      ] }] };
      if (cursorRequiresRefresh && refreshing) return new Promise(resolve => setTimeout(() => resolve({ status: 200, body }), 700));
    }
    else throw new Error('Unexpected request');
    return { status: 200, body };
  } };
}
