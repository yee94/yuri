import { modelSelectionIssue } from './chat-models-helpers';
import { expect, it } from 'vitest';
import {
  backfillActionPath,
  backfillBatchActions,
  backfillsPath,
  buildMemoryModelProviders,
  commandMemoryBackfill,
  DEFAULT_INITIAL_MEMORY_DAYS,
  DEFAULT_REENABLE_MEMORY_DAYS,
  estimateMemoryBackfillCount,
  filterRuns,
  formatRunDuration,
  formatRunTime,
  graphPath,
  hasRunningBackfills,
  hasUnfinishedBackfills,
  initializeMemory,
  initializePath,
  initializeRequestId,
  MEMORY_BACKFILL_DAY_OPTIONS,
  MEMORY_HISTORY_ONLY_DAY_OPTIONS,
  memoryInitializePayloadKey,
  memoryPath,
  modelPath,
  parseMemoryBackfills,
  parseMemoryPolicy,
  parseModelConfigResponse,
  readMemoryPanelPolicy,
  runsPath,
  runStateGroup,
  sameModelRef,
  sourceLinks,
  updateEntry,
  type Entry,
  type GraphEdge,
  type GraphTerm,
  type KnowledgeRun,
} from './usage-memory-core';
import {
  buildVizModel,
  computeFitCamera,
  filterGraphEntries,
  layoutWordCloud,
  projectSpherePoint,
  warmStartForceGraph,
} from './usage-memory-viz-core';

it('keeps session and project filters scoped, drops invalid evidence and uses catalog identity', () => {
  expect(memoryPath('matter', { sid: 'a&b', projectId: 'p', status: 'done' })).toContain('sid=a%26b');
  expect(graphPath({ projectId: 'p', q: 'relay' })).toContain('/knowledge/graph?');
  expect(graphPath({ projectId: 'p', q: 'relay' })).toContain('type=memory');
  expect(graphPath({ projectId: 'p', q: 'relay' })).toContain('limit=600');
  expect(graphPath({}, 'memory', 9999)).toContain('limit=600');
  expect(modelPath).toBe('/api/yuri/swarm/automation/knowledge/model');
  expect(runsPath()).toBe('/api/yuri/swarm/automation/knowledge/runs?limit=50&offset=0');
  expect(runsPath(500, -5)).toBe('/api/yuri/swarm/automation/knowledge/runs?limit=100&offset=0');
  expect(
    sourceLinks({
      links: [
        { sid: 's', catalogSid: 'remote' },
        { sid: 's', catalogSid: 'remote' },
        { sid: 'old', invalidated: true },
      ],
    }),
  ).toEqual([{ sid: 's', catalogSid: 'remote' }]);
});

it('builds graph hubs, edges, 3D sphere layout, word cloud boxes, and filters entries by scope/topic', () => {
  const items: Entry[] = [
    { entityType: 'memory', id: 'm1', revision: 2, scope: 'account', preview: 'Relay E2EE sync invariant', updatedAt: Date.now() },
    { entityType: 'memory', id: 'm2', revision: 1, projectId: 'Yuri', preview: 'Relay tunnel reconnect policy', updatedAt: Date.now() - 86_400_000 },
    { entityType: 'memory', id: 'm3', revision: 1, projectId: 'Yuri', preview: 'Liquid glass theme tokens', updatedAt: Date.now() - 172_800_000 },
  ];
  const edges: GraphEdge[] = [
    { from: 'm1', to: 'm2', kind: 'keyword', terms: ['Relay'], weight: 0.72 },
    { from: 'm2', to: 'm3', kind: 'session', terms: [], weight: 1 },
  ];
  const terms: GraphTerm[] = [
    { text: 'Relay', count: 2, ids: ['m1', 'm2'] },
    { text: 'Liquid Glass', count: 1, ids: ['m3'] },
  ];

  const model = buildVizModel(items, edges, terms, sid => (sid === 'account' ? 'Global' : sid));
  expect(model.hubs.map(h => h.scopeId)).toEqual(['account', 'Yuri']);
  expect(model.edges).toHaveLength(2);
  expect(model.nodes[1]!.degree).toBe(2);
  expect(model.terms[0]!.text).toBe('Relay');
  expect(model.terms[0]!.nodeSet.size).toBe(2);

  warmStartForceGraph(model, 24);
  const cam = computeFitCamera(model, 720, 340);
  expect(Number.isFinite(cam.x) && Number.isFinite(cam.y) && cam.zoom >= 0.45 && cam.zoom <= 1.32).toBe(true);

  const projected = projectSpherePoint(
    model.nodes[0]!.sx,
    model.nodes[0]!.sy,
    model.nodes[0]!.sz,
    model.nodes[0]!.alt,
    360,
    170,
    120,
    0.2,
    0.4,
  );
  expect(Number.isFinite(projected.x) && Number.isFinite(projected.y)).toBe(true);

  const boxes = layoutWordCloud(model.terms, 640, 320, (text, fs) => text.length * fs * 0.6);
  expect(boxes).toHaveLength(2);
  const [b0, b1] = boxes;
  expect(b0!.x0 < b1!.x1 && b0!.x1 > b1!.x0 && b0!.y0 < b1!.y1 && b0!.y1 > b1!.y0).toBe(false);

  expect(filterGraphEntries(items, 'Yuri', '', terms).map(x => x.id)).toEqual(['m2', 'm3']);
  expect(filterGraphEntries(items, '', 'Relay', terms).map(x => x.id)).toEqual(['m1', 'm2']);
  expect(filterGraphEntries(items, 'Yuri', 'Relay', terms).map(x => x.id)).toEqual(['m2']);
});

it('compares model refs and filters/formats background run console records', () => {
  expect(sameModelRef(null, null)).toBe(true);
  expect(sameModelRef(null, { providerID: 'p', modelID: 'm' })).toBe(false);
  expect(sameModelRef({ providerID: 'p', modelID: 'm' }, { providerID: 'p', modelID: 'm' })).toBe(true);
  expect(sameModelRef({ providerID: 'p', modelID: 'm1' }, { providerID: 'p', modelID: 'm2' })).toBe(false);

  expect(formatRunDuration(1000, 1020)).toBe('');
  expect(formatRunDuration(1000, 1450)).toBe('450ms');
  expect(formatRunDuration(1000, 3400)).toBe('2.4s');
  expect(formatRunDuration(0, 75_000)).toBe('1m 15s');

  const today = new Date(2026, 11, 31, 14, 5, 9).getTime();
  expect(formatRunTime(today, today + 5000)).toBe('14:05:09');
  expect(formatRunTime(new Date(2026, 11, 30, 9, 8, 7).getTime(), today)).toBe('12.30 09:08:07');

  const runs: KnowledgeRun[] = [
    { jobId: 'j1', consumer: 'memory', state: 'leased', createdAt: 100, updatedAt: 500, attempt: 1, retryCount: 0, projectId: 'Yuri', sid: 's1' },
    { jobId: 'j2', consumer: 'matter', state: 'committed', createdAt: 100, updatedAt: 2500, attempt: 1, retryCount: 0, projectId: 'Yuri', sid: 's2' },
    { jobId: 'j3', consumer: 'summary', state: 'retry_wait', createdAt: 100, updatedAt: 3500, attempt: 2, retryCount: 1, projectId: 'Relay', sid: 's3' },
    { jobId: 'j4', consumer: 'memory', state: 'superseded', createdAt: 100, updatedAt: 4000, attempt: 1, retryCount: 0, projectId: 'Relay', sid: 's4' },
  ];

  expect(runStateGroup('pending')).toBe('active');
  expect(runStateGroup('leased')).toBe('active');
  expect(runStateGroup('committed')).toBe('done');
  expect(runStateGroup('retry_wait')).toBe('attention');
  expect(runStateGroup('needs_review')).toBe('attention');
  expect(runStateGroup('cancelled')).toBe('ended');
  expect(runStateGroup('superseded')).toBe('ended');

  expect(filterRuns(runs, 'all', 'all')).toHaveLength(4);
  expect(filterRuns(runs, 'summary', 'attention').map(r => r.jobId)).toEqual(['j3']);
  expect(filterRuns(runs, 'memory', 'active').map(r => r.jobId)).toEqual(['j1']);
  expect(filterRuns(runs, 'all', 'ended').map(r => r.jobId)).toEqual(['j4']);
});

it('does not treat a conflict returned over HTTP 200 as a successful edit', async () => {
  await expect(
    updateEntry(async () => ({ applied: true, conflicted: true }), { entityType: 'memory', id: 'm', revision: 3 }, { body: 'new' }),
  ).rejects.toThrow();
});

it('shows existing history without opting in and skips the history probe for configured accounts', async () => {
  const calls: string[] = [];
  let configured = false;
  let total = 0;
  const send = async (path: string) => {
    calls.push(path);
    return path.endsWith('/policy') ? { enabled: false, configured } : { total };
  };
  expect((await readMemoryPanelPolicy(send)).showIntro).toBe(true);
  total = 2;
  expect(await readMemoryPanelPolicy(send)).toEqual({ enabled: false, configured: false, showIntro: false });
  configured = true;
  calls.length = 0;
  expect((await readMemoryPanelPolicy(send)).showIntro).toBe(false);
  expect(calls).toHaveLength(1);
});

it('parses memory policy configured and enabled flags distinctly', () => {
  expect(parseMemoryPolicy({ enabled: false, configured: false })).toEqual({ enabled: false, configured: false });
  expect(parseMemoryPolicy({ enabled: false, configured: true })).toEqual({ enabled: false, configured: true });
  expect(parseMemoryPolicy({ enabled: true, configured: true })).toEqual({ enabled: true, configured: true });
  expect(parseMemoryPolicy({ enabled: false })).toEqual({ enabled: false, configured: true });
  expect(parseMemoryPolicy({ enabled: true })).toEqual({ enabled: true, configured: true });
  expect(parseMemoryPolicy(null)).toBeNull();
  expect(parseMemoryPolicy({})).toBeNull();
});

it('initializes memory with selected model, days, and requestId and rejects partial responses', async () => {
  expect(initializePath).toBe('/api/yuri/swarm/automation/knowledge/initialize');
  expect(MEMORY_BACKFILL_DAY_OPTIONS).toEqual([0, 7, 30, 90, 180, 'all']);
  expect(MEMORY_HISTORY_ONLY_DAY_OPTIONS).toEqual([7, 30, 90, 180, 'all']);
  expect(DEFAULT_INITIAL_MEMORY_DAYS).toBe(30);
  expect(DEFAULT_REENABLE_MEMORY_DAYS).toBe(0);
  expect(initializeRequestId()).not.toBe(initializeRequestId());
  expect(memoryInitializePayloadKey(30, null)).toBe(memoryInitializePayloadKey(30, null));
  expect(memoryInitializePayloadKey(30, null)).not.toBe(memoryInitializePayloadKey(7, null));
  expect(memoryInitializePayloadKey(30, { providerID: 'openai', modelID: 'gpt-5-mini' })).not.toBe(
    memoryInitializePayloadKey(30, { providerID: 'openai', modelID: 'gpt-5' }),
  );

  const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
  const policy = await initializeMemory(
    async (path, method, body) => {
      calls.push({ path, method, body });
      return { enabled: true, configured: true };
    },
    { days: 30, selected: { providerID: 'openai', modelID: 'gpt-5-mini' }, requestId: 'req-1' },
  );
  expect(policy).toEqual({ enabled: true, configured: true });
  expect(calls).toEqual([
    {
      path: '/api/yuri/swarm/automation/knowledge/initialize',
      method: 'POST',
      body: { days: 30, selected: { providerID: 'openai', modelID: 'gpt-5-mini' }, requestId: 'req-1' },
    },
  ]);

  await expect(
    initializeMemory(async () => ({ enabled: false, configured: true }), { days: 0, selected: null, requestId: 'req-2' }),
  ).rejects.toThrow();
  await expect(
    initializeMemory(async () => ({ enabled: true, configured: false }), { days: 'all', selected: null, requestId: 'req-3' }),
  ).rejects.toThrow();
});

it('parses backfill batches without fabricating unknown totals and sends backfill commands', async () => {
  expect(backfillsPath).toBe('/api/yuri/swarm/automation/knowledge/backfills');
  expect(backfillActionPath('batch/1', 'pause')).toBe('/api/yuri/swarm/automation/knowledge/backfills/batch%2F1/pause');

  const parsed = parseMemoryBackfills({
    batches: [
      { id: 'b1', revision: 2, days: 30, state: 'running', completed: 12, total: 40, updatedAt: 1000, modelID: 'gpt-5-mini' },
      { id: 'b2', revision: 1, days: 'all', state: 'waiting', completed: 0, updatedAt: 2000 },
      { id: 'b3', revision: 3, days: 7, state: 'paused', completed: 5, total: -1, updatedAt: 3000 },
    ],
  });
  expect(parsed).toEqual([
    { id: 'b1', revision: 2, days: 30, state: 'running', completed: 12, total: 40, updatedAt: 1000, modelID: 'gpt-5-mini' },
    { id: 'b2', revision: 1, days: 'all', state: 'waiting', completed: 0, updatedAt: 2000 },
    { id: 'b3', revision: 3, days: 7, state: 'paused', completed: 5, updatedAt: 3000 },
  ]);
  expect('total' in parsed![1]!).toBe(false);
  expect('total' in parsed![2]!).toBe(false);
  expect(parseMemoryBackfills({})).toBeNull();
  expect(parseMemoryBackfills({ batches: [{ id: 'bad', state: 'bogus' }] })).toBeNull();

  expect(backfillBatchActions('running')).toEqual(['pause', 'cancel']);
  expect(backfillBatchActions('waiting')).toEqual(['pause', 'cancel']);
  expect(backfillBatchActions('paused')).toEqual(['resume', 'cancel']);
  expect(backfillBatchActions('completed')).toEqual([]);
  expect(backfillBatchActions('failed')).toEqual([]);
  expect(backfillBatchActions('cancelled')).toEqual([]);

  expect(hasRunningBackfills(parsed!)).toBe(true);
  expect(hasRunningBackfills([parsed![2]!])).toBe(false);
  expect(hasUnfinishedBackfills([parsed![2]!])).toBe(true);
  expect(
    hasUnfinishedBackfills([
      { id: 'b4', revision: 4, days: 30, state: 'completed', completed: 10, total: 10, updatedAt: 4000 },
      { id: 'b5', revision: 5, days: 7, state: 'cancelled', completed: 2, updatedAt: 5000 },
    ]),
  ).toBe(false);

  const cmdCalls: Array<{ path: string; method?: string }> = [];
  expect(
    await commandMemoryBackfill(
      async (path, method) => {
        cmdCalls.push({ path, method });
        return { accepted: true };
      },
      'b1',
      'resume',
    ),
  ).toBe(true);
  expect(cmdCalls).toEqual([{ path: '/api/yuri/swarm/automation/knowledge/backfills/b1/resume', method: 'POST' }]);
  expect(await commandMemoryBackfill(async () => ({ accepted: false }), 'b1', 'cancel')).toBe(false);
});

it('detects unavailable selected models while preserving the selection and builds provider groups', () => {
  const cfg = parseModelConfigResponse({
    selected: { providerID: 'openai', modelID: 'removed-model' },
    models: [
      { providerID: 'openai', modelID: 'gpt-5-mini', label: 'GPT-5 mini' },
      { providerID: 'anthropic', modelID: 'claude-haiku', label: 'Claude Haiku' },
    ],
  });
  expect(cfg).not.toBeNull();
  expect(cfg!.selected).toEqual({ providerID: 'openai', modelID: 'removed-model' });
  const providers = buildMemoryModelProviders(cfg!.models);
  expect(modelSelectionIssue(cfg!.selected, { providers })).toBe('unavailable');
  expect(modelSelectionIssue(null, { providers })).toBeNull();
  expect(modelSelectionIssue({ providerID: 'openai', modelID: 'gpt-5-mini' }, { providers })).toBeNull();
  expect(providers).toHaveLength(2);
  expect(providers[0]?.id).toBe('openai');
});

it('estimates local backfill session counts conservatively and returns null when index is incomplete', () => {
  const now = 1_700_000_000_000;
  const day = 86_400_000;
  const self = { deviceId: 'dev-1', instanceId: 'gw-1' };
  const sessions = [
    { writer: { deviceId: 'dev-1', gatewayId: 'gw-1' }, updatedAt: now - 2 * day },
    { writer: { deviceId: 'dev-1', gatewayId: 'gw-1' }, updatedAt: now - 20 * day },
    { writer: { deviceId: 'dev-1', gatewayId: 'gw-1' }, updatedAt: now - 100 * day },
    { writer: { deviceId: 'dev-2', gatewayId: 'gw-2' }, updatedAt: now - 1 * day },
  ];
  const fullSnapshot = { active: true, complete: true, missingScopes: [], sessions };

  expect(estimateMemoryBackfillCount({ days: 0, snapshot: null, self: null, now })).toBe(0);
  expect(estimateMemoryBackfillCount({ days: 30, snapshot: null, self, now })).toBeNull();
  expect(estimateMemoryBackfillCount({ days: 30, snapshot: fullSnapshot, self: null, now })).toBeNull();
  expect(estimateMemoryBackfillCount({ days: 30, snapshot: { ...fullSnapshot, active: false }, self, now })).toBeNull();
  expect(estimateMemoryBackfillCount({ days: 30, snapshot: { ...fullSnapshot, complete: false }, self, now })).toBeNull();
  expect(estimateMemoryBackfillCount({ days: 30, snapshot: { ...fullSnapshot, missingScopes: ['s1'] }, self, now })).toBeNull();
  expect(estimateMemoryBackfillCount({ days: 7, snapshot: fullSnapshot, self, now })).toBe(1);
  expect(estimateMemoryBackfillCount({ days: 30, snapshot: fullSnapshot, self, now })).toBe(2);
  expect(estimateMemoryBackfillCount({ days: 'all', snapshot: fullSnapshot, self, now })).toBe(3);

  // Missing timestamps must not guess whether a session falls in the window
  const missingTsSnapshot = {
    ...fullSnapshot,
    sessions: [...sessions, { writer: { deviceId: 'dev-1', gatewayId: 'gw-1' } }],
  };
  expect(estimateMemoryBackfillCount({ days: 30, snapshot: missingTsSnapshot, self, now })).toBeNull();
  expect(estimateMemoryBackfillCount({ days: 'all', snapshot: missingTsSnapshot, self, now })).toBe(4);
});
