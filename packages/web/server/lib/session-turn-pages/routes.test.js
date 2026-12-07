import { describe, expect, it, vi } from 'vitest';

import { makeOpenCodeV2Client } from '../opencode/v2-client.js';
import { registerSessionTurnPageRoutes } from './routes.js';
import {
  projectSessionMessage as projectSessionMessageRecord,
  projectSessionMessageRecords,
} from './session-message-projection.js';

vi.mock('../opencode/v2-client.js', () => ({ makeOpenCodeV2Client: vi.fn() }));

const registry = () => {
  const routes = new Map();
  return {
    app: {
      get: (path, handler) => routes.set(`GET ${path}`, handler),
      put: (path, handler) => routes.set(`PUT ${path}`, handler),
      post: (path, handler) => routes.set(`POST ${path}`, handler),
      delete: (path, handler) => routes.set(`DELETE ${path}`, handler),
    },
    route: (method, path) => routes.get(`${method} ${path}`),
  };
};

const response = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const ROUTE = '/api/yuri/sessions/:sessionID/messages';

describe('projectSessionMessageRecord (host SessionMessage → {info, parts})', () => {
  it('drops idle control and projects two-turn wire without duplicate text', () => {
    const records = projectSessionMessageRecords([
      {
        id: 'msg_u1',
        type: 'user',
        time: { created: 1 },
        text: 'UI-E2E-FINAL-BUILD',
        sessionID: 'ses_1',
      },
      {
        id: 'msg_a1',
        type: 'assistant',
        time: { created: 2, completed: 3 },
        sessionID: 'ses_1',
        agent: 'build',
        model: { id: 'glm-5.3-flash', providerID: 'zai-coding-plan', variant: 'default' },
        content: [
          { type: 'reasoning', text: 'think' },
          { type: 'text', text: 'FINAL_BUILD_OK' },
        ],
        finish: 'stop',
        rawFinish: 'stop',
      },
      {
        id: 'msg_u2',
        type: 'user',
        time: { created: 4 },
        text: 'UI-E2E-FINAL-FOLLOWUP',
        sessionID: 'ses_1',
      },
      {
        id: 'msg_a2',
        type: 'assistant',
        time: { created: 5, completed: 6 },
        sessionID: 'ses_1',
        agent: 'build',
        model: { id: 'glm-5.3-flash', providerID: 'zai-coding-plan', variant: 'default' },
        text: 'FINAL_FOLLOWUP_OK',
        content: [
          { type: 'reasoning', text: 'think2' },
          { type: 'text', text: 'FINAL_FOLLOWUP_OK' },
        ],
        finish: 'stop',
      },
      {
        id: 'msg_idle',
        type: 'idle',
        outcome: 'succeeded',
        time: { created: 7 },
      },
    ]);

    expect(records.map((row) => [row.info.role, row.info.id])).toEqual([
      ['user', 'msg_u1'],
      ['assistant', 'msg_a1'],
      ['user', 'msg_u2'],
      ['assistant', 'msg_a2'],
    ]);
    const leadingIdleRecords = projectSessionMessageRecords([
      { id: 'msg_idle_leading', type: 'idle', outcome: 'succeeded', time: { created: 1 } },
      { id: 'msg_u_after_idle', type: 'user', time: { created: 2 }, text: 'after idle', sessionID: 'ses_1' },
    ]);
    expect(leadingIdleRecords[0]?.info.precededByTurnIdle).toEqual({
      id: 'msg_idle_leading',
      outcome: 'succeeded',
    });
    expect(projectSessionMessageRecord({
      id: 'msg_idle2',
      type: 'idle',
      outcome: 'failed',
      time: { created: 1 },
    })).toBeNull();

    const follow = records[3];
    expect(follow.parts.filter((part) => part.type === 'text')).toHaveLength(1);
    expect(follow.parts.find((part) => part.type === 'text').text).toBe('FINAL_FOLLOWUP_OK');
    expect(follow.info.model).toEqual({
      providerID: 'zai-coding-plan',
      modelID: 'glm-5.3-flash',
      variant: 'default',
    });
    expect(follow.info.type).toBeUndefined();
    expect(follow.info.rawFinish).toBeUndefined();
  });
});

describe('registerSessionTurnPageRoutes', () => {
  it('registers GET /api/yuri/sessions/:sessionID/messages', () => {
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
    });
    expect(route('GET', ROUTE)).toEqual(expect.any(Function));
  });

  it('rejects turns outside 1..10', async () => {
    const loadPage = vi.fn();
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const handler = route('GET', ROUTE);

    for (const turns of ['0', '11', '-1', 'abc', '']) {
      const res = response();
      await handler({
        params: { sessionID: 'ses_1' },
        query: { turns },
        headers: {},
      }, res);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(loadPage).not.toHaveBeenCalled();
      loadPage.mockClear();
    }
  });

  it('rejects scanLimit outside 10..200', async () => {
    const loadPage = vi.fn();
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const handler = route('GET', ROUTE);

    for (const scanLimit of ['9', '201', '0', 'nope']) {
      const res = response();
      await handler({
        params: { sessionID: 'ses_1' },
        query: { turns: '3', scanLimit },
        headers: {},
      }, res);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(loadPage).not.toHaveBeenCalled();
      loadPage.mockClear();
    }
  });

  it('passes turns, scanLimit, before, and directory to the service and returns success JSON', async () => {
    const loadPage = vi.fn(async () => ({
      ok: true,
      records: [
        { info: { id: 'msg_u1', role: 'user' }, parts: [{ type: 'text', text: 'hi' }] },
        { info: { id: 'msg_a1', role: 'assistant' }, parts: [{ type: 'text', text: 'ok' }] },
      ],
      turnCount: 1,
      cursor: 'msg_u1',
      complete: false,
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_42' },
      query: {
        turns: '3',
        scanLimit: '50',
        before: 'msg_cursor',
        directory: '/repo/project',
      },
      headers: {},
    }, res);

    expect(loadPage).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'ses_42',
      turns: 3,
      scanLimit: 50,
      before: 'msg_cursor',
      directory: '/repo/project',
    }));
    expect(res.statusCode).toBe(200);
    expect(res.body.turnCount).toBe(1);
    expect(res.body.cursor).toBe('msg_u1');
    expect(res.body.complete).toBe(false);
    expect(Array.isArray(res.body.records)).toBe(true);
    expect(res.body.records).toHaveLength(2);
  });

  it('drops reasoning parts when includeReasoning=false and keeps tokens.reasoning', async () => {
    const loadPage = vi.fn(async () => ({
      ok: true,
      records: [{
        info: {
          id: 'msg_a1',
          role: 'assistant',
          tokens: { input: 1, output: 2, reasoning: 42 },
        },
        parts: [
          { id: 'r1', type: 'reasoning', text: 'private' },
          { id: 't1', type: 'text', text: 'answer' },
        ],
      }],
      turnCount: 0,
      cursor: null,
      complete: true,
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });

    const stripped = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { includeReasoning: 'false' },
      headers: {},
    }, stripped);
    expect(stripped.statusCode).toBe(200);
    expect(stripped.body.records[0].parts).toEqual([
      expect.objectContaining({ id: 't1', type: 'text', text: 'answer' }),
    ]);
    expect(stripped.body.records[0].info.tokens.reasoning).toBe(42);
    expect(JSON.stringify(stripped.body)).not.toContain('private');

    const kept = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: {},
      headers: {},
    }, kept);
    expect(kept.body.records[0].parts.some((part) => part.type === 'reasoning')).toBe(true);
  });

  it('normalizes native SessionMessage content before slim+reasoning so content cannot leak', async () => {
    const loadPage = vi.fn(async () => ({
      ok: true,
      records: [{
        id: 'msg_a1',
        sessionID: 'ses_1',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        agent: 'build',
        model: { providerID: 'p', id: 'm' },
        tokens: { input: 1, output: 2, reasoning: 9 },
        content: [
          { type: 'reasoning', text: 'SECRET_REASONING_BODY' },
          { type: 'text', text: 'visible-answer' },
          {
            type: 'tool',
            name: 'bash',
            id: 'call_1',
            state: { status: 'completed', title: 'ran', output: 'HUGE_TOOL_OUTPUT' },
          },
        ],
      }],
      turnCount: 0,
      cursor: null,
      complete: true,
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });

    const stripped = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { includeReasoning: 'false' },
      headers: {},
    }, stripped);

    expect(stripped.statusCode).toBe(200);
    const record = stripped.body.records[0];
    expect(record.info.id).toBe('msg_a1');
    expect(record.info.role).toBe('assistant');
    expect(record.info.tokens.reasoning).toBe(9);
    expect(record.info.content).toBeUndefined();
    expect(record.parts.every((part) => part.type !== 'reasoning')).toBe(true);
    expect(record.parts.some((part) => part.type === 'text' && part.text === 'visible-answer')).toBe(true);
    const tool = record.parts.find((part) => part.type === 'tool');
    expect(tool.slim).toBe(true);
    expect(tool.state.output).toBeUndefined();
    expect(stripped.body.partsProjection).toBe('slim-v1');
    const serialized = JSON.stringify(stripped.body);
    expect(serialized).not.toContain('SECRET_REASONING_BODY');
    expect(serialized).not.toContain('HUGE_TOOL_OUTPUT');
  });

  it('maps upstream service errors to an upstream HTTP status', async () => {
    const loadPage = vi.fn(async () => ({
      ok: false,
      error: 'upstream',
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '3' },
      headers: {},
    }, res);

    expect(res.statusCode).toBeGreaterThanOrEqual(502);
    expect(res.statusCode).toBeLessThan(600);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/upstream/i) });
  });

  it('maps too-large / scan-limit service errors to a client or payload status', async () => {
    for (const error of ['too_large', 'scan_limit', 'max_scan_pages', 'max_scan_messages']) {
      const loadPage = vi.fn(async () => ({ ok: false, error }));
      const { app, route } = registry();
      registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
      const res = response();

      await route('GET', ROUTE)({
        params: { sessionID: 'ses_1' },
        query: { turns: '3' },
        headers: {},
      }, res);

      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(res.body?.error ?? res.body?.code).toEqual(expect.stringMatching(/large|scan|limit|page|message/i));
    }
  });

  it('maps invalid_cursor service errors to HTTP 400', async () => {
    const loadPage = vi.fn(async () => ({ ok: false, error: 'invalid_cursor' }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '3', before: 'oc1.bad' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({
      error: expect.stringMatching(/cursor|invalid/i),
    });
  });

  it('forwards an observable AbortSignal into loadPage', async () => {
    const controller = new AbortController();
    const loadPage = vi.fn(async ({ signal }) => {
      expect(signal).toBeTruthy();
      expect(signal.aborted).toBe(false);
      return {
        ok: true,
        records: [],
        turnCount: 0,
        cursor: null,
        complete: true,
      };
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '2' },
      headers: {},
      signal: controller.signal,
      aborted: false,
    }, res);

    expect(loadPage).toHaveBeenCalledTimes(1);
    const call = loadPage.mock.calls[0][0];
    expect(call.signal).toBeDefined();
    // Either the request signal is passed through, or the route builds a linked AbortSignal.
    if (call.signal === controller.signal) {
      expect(call.signal.aborted).toBe(false);
    } else {
      expect(typeof call.signal.aborted).toBe('boolean');
    }
    expect(res.statusCode).toBe(200);
  });

  const okPage = () => ({
    ok: true,
    records: [],
    turnCount: 0,
    cursor: null,
    complete: true,
  });

  /** Resolve the scanLimit the route handed the service for one request. */
  const resolvedScanLimit = async (query) => {
    const loadPage = vi.fn(async () => okPage());
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query,
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    return loadPage.mock.calls[0][0].scanLimit;
  };

  it('defaults turns=3 and applies the host-owned scan width', async () => {
    const loadPage = vi.fn(async () => okPage());
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: {},
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(loadPage).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'ses_1',
      turns: 3,
      scanLimit: 100,
    }));
  });

  it('applies the same width to prepend, which always carries before', async () => {
    expect(await resolvedScanLimit({ turns: '4', before: 'msg_cursor' })).toBe(100);
  });

  it('lets an explicit client scanLimit override the host default', async () => {
    expect(await resolvedScanLimit({ turns: '3', scanLimit: '80' })).toBe(80);
  });

  const toolRecord = () => ({
    info: { id: 'msg_a1', role: 'assistant' },
    parts: [{
      id: 'prt_1',
      type: 'tool',
      tool: 'bash',
      state: { status: 'completed', title: 'ran bash', output: 'x'.repeat(4000) },
    }],
  });

  /** Send one request and return the JSON body the route produced. */
  const pageBody = async (query) => {
    const loadPage = vi.fn(async () => ({
      ok: true,
      records: [toolRecord()],
      turnCount: 1,
      cursor: null,
      complete: true,
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query,
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    return res.body;
  };

  it('projects tool parts on a first packet and labels the response', async () => {
    const body = await pageBody({ turns: '3' });

    expect(body.partsProjection).toBe('slim-v1');
    const part = body.records[0].parts[0];
    expect(part.slim).toBe(true);
    expect(part.state.status).toBe('completed');
    expect(part.state.output).toBeUndefined();
  });

  it('projects tool parts on prepend pages with the same slim-v1 label', async () => {
    const body = await pageBody({ turns: '4', before: 'msg_cursor' });

    expect(body.partsProjection).toBe('slim-v1');
    const part = body.records[0].parts[0];
    expect(part.slim).toBe(true);
    expect(part.state.status).toBe('completed');
    expect(part.state.output).toBeUndefined();
  });

  it('projects message summary.diffs to L1 slim list + markers before serializing a turn-page response', async () => {
    const patch = 'diff-body-'.repeat(20_000);
    const loadPage = vi.fn(async () => ({
      ok: true,
      records: [{
        info: {
          id: 'msg_u1',
          role: 'user',
          summary: {
            diffs: [{
              file: 'src/large.ts',
              status: 'modified',
              additions: 9,
              deletions: 3,
              patch,
              before: 'old',
              after: 'new',
            }],
          },
        },
        parts: [],
      }],
      turnCount: 1,
      cursor: null,
      complete: true,
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '3' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.records[0].info.summary).toEqual({
      diffs: [{
        file: 'src/large.ts',
        status: 'modified',
        additions: 9,
        deletions: 3,
      }],
      diffCount: 1,
      hasDiffs: true,
    });
    expect(JSON.stringify(res.body)).not.toContain(patch);
    expect(JSON.stringify(res.body)).not.toContain('"before"');
    expect(JSON.stringify(res.body)).not.toContain('"after"');
  });

  it('keeps L1 turn-page serialization under 256KiB for a 463-file / ~14MB patch summary', async () => {
    const patchBody = 'P'.repeat(Math.floor((14 * 1024 * 1024) / 463));
    const diffs = Array.from({ length: 463 }, (_, i) => ({
      file: `src/generated/file-${i}.ts`,
      status: 'modified',
      additions: i % 7,
      deletions: i % 3,
      patch: `${patchBody}-${i}`,
      before: `before-${i}`,
      after: `after-${i}`,
      from: `from-${i}`,
      to: `to-${i}`,
    }));
    const loadPage = vi.fn(async () => ({
      ok: true,
      records: [{
        info: {
          id: 'msg_huge',
          role: 'user',
          summary: { title: 'huge', diffs },
        },
        parts: [{ id: 'prt_1', type: 'text', text: 'ok' }],
      }],
      turnCount: 1,
      cursor: null,
      complete: true,
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
    const res = response();

    await route('GET', ROUTE)({
      params: { sessionID: 'ses_huge' },
      query: { turns: '1' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    const serialized = JSON.stringify(res.body);
    const summary = res.body.records[0].info.summary;
    expect(summary.diffCount).toBe(463);
    expect(summary.hasDiffs).toBe(true);
    expect(summary.diffs).toHaveLength(463);
    expect(summary.diffs[0]).toEqual({
      file: 'src/generated/file-0.ts',
      status: 'modified',
      additions: 0,
      deletions: 0,
    });
    expect(summary.diffs[462]).toEqual({
      file: 'src/generated/file-462.ts',
      status: 'modified',
      additions: 462 % 7,
      deletions: 462 % 3,
    });
    expect(serialized).not.toContain(patchBody.slice(0, 64));
    expect(serialized).not.toContain('"patch"');
    expect(serialized).not.toContain('"before"');
    expect(serialized).not.toContain('"after"');
    expect(serialized).not.toContain('"from"');
    expect(serialized).not.toContain('"to"');
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(256 * 1024);
  });

  it('projects file parts on first packet and prepend the same way', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
      Buffer.from([0x00, 0x00, 0x00, 0x0D]),
      Buffer.from('IHDR'),
      Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03, 0x08, 0x02, 0x00, 0x00, 0x00]),
      Buffer.alloc(4),
    ]);
    const url = `data:image/png;base64,${png.toString('base64')}`;
    const fileRecord = () => ({
      info: { id: 'msg_u1', role: 'user' },
      parts: [{
        id: 'prt_file',
        type: 'file',
        mime: 'image/png',
        filename: 'shot.png',
        url,
      }],
    });
    const loadPage = vi.fn(async () => ({
      ok: true,
      records: [fileRecord()],
      turnCount: 1,
      cursor: 'oc1.next',
      complete: false,
    }));
    const page = async (query) => {
      const { app, route } = registry();
      registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });
      const res = response();
      await route('GET', ROUTE)({ params: { sessionID: 'ses_1' }, query, headers: {} }, res);
      expect(res.statusCode).toBe(200);
      return res.body;
    };

    const first = await page({ turns: '3' });
    expect(first.partsProjection).toBe('slim-v1');
    expect(first.turnCount).toBe(1);
    expect(first.records[0].parts[0]).toMatchObject({
      type: 'file',
      mime: 'image/png',
      filename: 'shot.png',
      width: 2,
      height: 3,
      slim: true,
    });
    expect(first.records[0].parts[0].url).toBeUndefined();
    expect(JSON.stringify(first.records[0].parts[0])).not.toContain('base64');

    const prepend = await page({ turns: '3', before: 'oc1.next' });
    expect(prepend.partsProjection).toBe('slim-v1');
    expect(prepend.records[0].parts[0]).toMatchObject({
      type: 'file',
      mime: 'image/png',
      filename: 'shot.png',
      width: 2,
      height: 3,
      slim: true,
    });
    expect(prepend.records[0].parts[0].url).toBeUndefined();
    expect(JSON.stringify(prepend.records[0].parts[0])).not.toContain('base64');
  });

  it('does not abort on normal GET request close after a successful response', async () => {
    let capturedSignal;
    const loadPage = vi.fn(async ({ signal }) => {
      capturedSignal = signal;
      return {
        ok: true,
        records: [{ info: { id: 'msg_u1', role: 'user' }, parts: [] }],
        turnCount: 1,
        cursor: null,
        complete: true,
      };
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });

    const listeners = new Map();
    const req = {
      params: { sessionID: 'ses_1' },
      query: { turns: '1' },
      headers: {},
      aborted: false,
      destroyed: false,
      once(event, handler) {
        listeners.set(event, handler);
      },
    };
    const res = {
      ...response(),
      writableEnded: false,
      once(event, handler) {
        listeners.set(`res:${event}`, handler);
      },
    };

    await route('GET', ROUTE)(req, res);

    expect(res.statusCode).toBe(200);
    // Simulate normal completion: response ends, then request close fires.
    res.writableEnded = true;
    listeners.get('close')?.();
    listeners.get('res:close')?.();

    expect(capturedSignal?.aborted).toBe(false);
  });

  it('aborts when the client disconnects before the response ends', async () => {
    let capturedSignal;
    let resolveLoad;
    const loadPage = vi.fn(async ({ signal }) => {
      capturedSignal = signal;
      await new Promise((resolve) => {
        resolveLoad = resolve;
      });
      if (signal?.aborted) {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
      return {
        ok: true,
        records: [],
        turnCount: 0,
        cursor: null,
        complete: true,
      };
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, { sessionTurnPageService: { loadPage } });

    const listeners = new Map();
    const req = {
      params: { sessionID: 'ses_1' },
      query: { turns: '1' },
      headers: {},
      aborted: false,
      destroyed: false,
      once(event, handler) {
        listeners.set(event, handler);
      },
    };
    const res = {
      ...response(),
      writableEnded: false,
      once(event, handler) {
        listeners.set(`res:${event}`, handler);
      },
    };

    const pending = route('GET', ROUTE)(req, res);
    // Client disconnect while response still open.
    listeners.get('res:close')?.();
    expect(capturedSignal?.aborted).toBe(true);
    resolveLoad?.();
    await pending;
  });

  it('default fetch uses message.list SessionMessageInfo[] + cursor and projects {info, parts}', async () => {
    const list = vi.fn(async () => ({
      data: [
        { id: 'msg_a1', type: 'assistant', time: { created: 2, completed: 3 }, content: [{ type: 'text', text: 'ok' }] },
        { id: 'msg_u1', type: 'user', time: { created: 1 }, text: 'hi' },
      ],
      cursor: { previous: null, next: null },
    }));
    makeOpenCodeV2Client.mockReturnValue({
      message: { list },
      session: { messages: undefined, status: undefined, abort: undefined },
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({ Authorization: 'secret' }),
    });
    const res = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '1' },
      headers: {},
    }, res);

    expect(list).toHaveBeenCalledWith({
      sessionID: 'ses_1',
      limit: 100,
      order: 'desc',
    }, expect.objectContaining({ signal: expect.any(Object) }));
    expect(res.statusCode).toBe(200);
    expect(res.body.complete).toBe(true);
    expect(res.body.records).toEqual([
      expect.objectContaining({
        info: expect.objectContaining({ id: 'msg_u1', role: 'user' }),
        parts: [expect.objectContaining({ type: 'text', text: 'hi' })],
      }),
      expect.objectContaining({
        info: expect.objectContaining({ id: 'msg_a1', role: 'assistant' }),
        parts: [expect.objectContaining({ type: 'text', text: 'ok' })],
      }),
    ]);
  });

  it('default fetch continues desc pages with cursor.next only, never order + cursor', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({
        data: [{ id: 'msg_a2', type: 'assistant', time: { created: 4, completed: 5 }, content: [{ type: 'text', text: 'later' }] }],
        cursor: { previous: 'raw_prev', next: 'raw_next' },
      })
      .mockResolvedValueOnce({
        data: [
          { id: 'msg_a1', type: 'assistant', time: { created: 2, completed: 3 }, content: [{ type: 'text', text: 'ok' }] },
          { id: 'msg_u1', type: 'user', time: { created: 1 }, text: 'hi' },
        ],
        cursor: { previous: 'raw_prev_2', next: null },
      });
    makeOpenCodeV2Client.mockReturnValue({
      message: { list },
      session: { messages: undefined, status: undefined, abort: undefined },
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
    });
    const res = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '1' },
      headers: {},
    }, res);

    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0][0]).toEqual({ sessionID: 'ses_1', limit: 100, order: 'desc' });
    expect(list.mock.calls[1][0]).toEqual({ sessionID: 'ses_1', limit: 100, cursor: 'raw_next' });
    expect(res.statusCode).toBe(200);
    expect(res.body.complete).toBe(true);
    expect(res.body.records.map((record) => record.info.id)).toEqual(['msg_u1', 'msg_a1', 'msg_a2']);
  });

  it('drops v2 idle/control rows and does not double-expand text+content (FINAL-GATE cold reload)', async () => {
    // Real wire shape from isolated backend hard-reload sessions:
    // user + assistant(content) + idle outcome=succeeded, and assistants that
    // occasionally carry both top-level text and content[].text.
    const list = vi.fn(async () => ({
      data: [
        {
          id: 'msg_idle_ok',
          time: { created: 4 },
          type: 'idle',
          outcome: 'succeeded',
        },
        {
          id: 'msg_a_follow',
          time: { created: 3, completed: 4 },
          type: 'assistant',
          agent: 'build',
          model: { id: 'glm-5.3-flash', providerID: 'zai-coding-plan', variant: 'default' },
          // Both carriers present — must project exactly one text part.
          text: 'FINAL_FOLLOWUP_OK',
          content: [
            { type: 'reasoning', text: 'think' },
            { type: 'text', text: 'FINAL_FOLLOWUP_OK' },
          ],
          finish: 'stop',
          rawFinish: 'stop',
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 1, cache: { read: 0, write: 0 } },
        },
        {
          id: 'msg_u_follow',
          time: { created: 2 },
          type: 'user',
          text: 'UI-E2E-FINAL-FOLLOWUP',
        },
        {
          id: 'msg_a1',
          time: { created: 1, completed: 2 },
          type: 'assistant',
          agent: 'build',
          model: { id: 'glm-5.3-flash', providerID: 'zai-coding-plan', variant: 'default' },
          content: [
            { type: 'reasoning', text: 'first think' },
            { type: 'text', text: 'FINAL_BUILD_OK' },
          ],
          finish: 'stop',
        },
        {
          id: 'msg_u1',
          time: { created: 0 },
          type: 'user',
          text: 'UI-E2E-FINAL-BUILD',
        },
      ],
      cursor: { previous: null, next: null },
    }));
    makeOpenCodeV2Client.mockReturnValue({
      message: { list },
      session: { messages: undefined, status: undefined, abort: undefined },
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
    });
    const res = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_final_build' },
      query: { turns: '2' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.records.map((row) => row.info.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(res.body.records.map((row) => row.info.id)).toEqual([
      'msg_u1',
      'msg_a1',
      'msg_u_follow',
      'msg_a_follow',
    ]);
    // No idle / control leakage into ChatMessage props.
    expect(res.body.records.some((row) => row.info.role === 'idle' || row.info.type === 'idle')).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('"type":"idle"');

    const firstAssistant = res.body.records[1];
    expect(firstAssistant.info.agent).toBe('build');
    expect(firstAssistant.info.modelID).toBe('glm-5.3-flash');
    expect(firstAssistant.info.model).toEqual({
      providerID: 'zai-coding-plan',
      modelID: 'glm-5.3-flash',
      variant: 'default',
    });
    expect(firstAssistant.info.type).toBeUndefined();
    expect(firstAssistant.info.rawFinish).toBeUndefined();
    const firstTexts = firstAssistant.parts.filter((part) => part.type === 'text');
    expect(firstTexts).toHaveLength(1);
    expect(firstTexts[0].text).toBe('FINAL_BUILD_OK');

    const followAssistant = res.body.records[3];
    const followTexts = followAssistant.parts.filter((part) => part.type === 'text');
    expect(followTexts).toHaveLength(1);
    expect(followTexts[0].text).toBe('FINAL_FOLLOWUP_OK');
    expect(followAssistant.parts.filter((part) => part.type === 'reasoning')).toHaveLength(1);
  });

  it('keeps provider.auth 401 assistant error and drops idle failed control', async () => {
    const list = vi.fn(async () => ({
      data: [
        { id: 'msg_idle_fail', time: { created: 3 }, type: 'idle', outcome: 'failed' },
        {
          id: 'msg_a_401',
          time: { created: 2, completed: 3 },
          type: 'assistant',
          agent: 'build',
          model: { id: 'deepseek-flash', providerID: 'deepseek', variant: 'default' },
          content: null,
          finish: 'error',
          error: {
            type: 'provider.auth',
            message: 'Authentication Fails, Your api key: **** is invalid',
            status: 401,
          },
        },
        { id: 'msg_u_401', time: { created: 1 }, type: 'user', text: 'UI-E2E-FINAL-DS' },
      ],
      cursor: { previous: null, next: null },
    }));
    makeOpenCodeV2Client.mockReturnValue({
      message: { list },
      session: { messages: undefined, status: undefined, abort: undefined },
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
    });
    const res = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_ds' },
      query: { turns: '1' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.records).toHaveLength(2);
    expect(res.body.records.map((row) => row.info.role)).toEqual(['user', 'assistant']);
    const assistant = res.body.records[1];
    expect(assistant.info.finish).toBe('error');
    expect(assistant.info.error).toEqual({
      type: 'provider.auth',
      message: 'Authentication Fails, Your api key: **** is invalid',
      status: 401,
    });
    expect(assistant.parts).toEqual([]);
  });

  it('default fetch throws on message.list failure and maps to upstream', async () => {
    makeOpenCodeV2Client.mockReturnValue({
      message: { list: vi.fn(async () => { throw Object.assign(new Error('upstream'), { status: 500 }); }) },
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
    });
    const res = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '1' },
      headers: {},
    }, res);
    expect(res.statusCode).toBeGreaterThanOrEqual(502);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/upstream/i) });
  });

  it('default fetch rejects HeyAPI data/error shapes without a SessionMessageInfo array', async () => {
    makeOpenCodeV2Client.mockReturnValue({
      message: { list: vi.fn(async () => ({ error: { status: 500 }, data: undefined })) },
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
    });
    const res = response();
    await route('GET', ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { turns: '1' },
      headers: {},
    }, res);
    expect(res.statusCode).toBeGreaterThanOrEqual(502);
    expect(res.body.records).toBeUndefined();
  });
});

const EXACT_MESSAGE_ROUTE = '/api/session/:sessionID/message/:messageID';
const CHANGES_ROUTE = '/api/yuri/sessions/:sessionID/changes';

describe('registerSessionTurnPageRoutes — exact message GET', () => {
  it('removes message/content native fields at the exact serialization boundary', async () => {
    const payload = { id: 'msg_1', type: 'assistant', native: { replay: 'opaque' }, content: [
      { type: 'reasoning', text: 'keep', native: { reasoningEncryptedContent: 'encrypted' } },
      { type: 'tool', native: { itemId: 'upstream' }, input: { native: 'business' } },
    ] };
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      fetchExactMessage: async () => payload,
    });
    const res = response();
    await route('GET', EXACT_MESSAGE_ROUTE)({ params: { sessionID: 'ses_1', messageID: 'msg_1' }, query: {}, headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ id: 'msg_1', type: 'assistant', content: [
      { type: 'reasoning', text: 'keep' }, { type: 'tool', input: { native: 'business' } },
    ] });
    expect(payload).toHaveProperty('native');
  });
  it('registers GET /api/session/:sessionID/message/:messageID', () => {
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      fetchExactMessage: vi.fn(),
    });
    expect(route('GET', EXACT_MESSAGE_ROUTE)).toEqual(expect.any(Function));
  });

  it('returns original message shape with L1 summary projection only', async () => {
    const patch = '@@ huge @@\n' + 'x'.repeat(2000);
    const fetchExactMessage = vi.fn(async () => ({
      info: {
        id: 'msg_1',
        role: 'user',
        summary: {
          title: 'turn',
          diffs: [{
            file: 'a.ts',
            status: 'modified',
            additions: 2,
            deletions: 1,
            patch,
          }],
        },
      },
      parts: [{ id: 'prt_1', type: 'text', text: 'hello' }],
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      fetchExactMessage,
    });
    const res = response();

    await route('GET', EXACT_MESSAGE_ROUTE)({
      params: { sessionID: 'ses_1', messageID: 'msg_1' },
      query: { directory: '/repo' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(fetchExactMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'ses_1',
      messageID: 'msg_1',
      directory: '/repo',
    }));
    expect(res.body).toEqual({
      info: {
        id: 'msg_1',
        role: 'user',
        summary: {
          title: 'turn',
          diffs: [{
            file: 'a.ts',
            status: 'modified',
            additions: 2,
            deletions: 1,
          }],
          diffCount: 1,
          hasDiffs: true,
        },
      },
      parts: [{ id: 'prt_1', type: 'text', text: 'hello' }],
    });
    expect(JSON.stringify(res.body)).not.toContain(patch);
  });

  it('rejects oversize messageID / sessionID with 400', async () => {
    const fetchExactMessage = vi.fn();
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      fetchExactMessage,
    });
    const handler = route('GET', EXACT_MESSAGE_ROUTE);

    const oversize = 'm'.repeat(513);
    const res = response();
    await handler({
      params: { sessionID: 'ses_1', messageID: oversize },
      query: {},
      headers: {},
    }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('invalid_message');
    expect(fetchExactMessage).not.toHaveBeenCalled();
  });

  it('maps not_found to HTTP 404', async () => {
    const fetchExactMessage = vi.fn(async () => {
      const error = new Error('not_found');
      error.code = 'not_found';
      throw error;
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      fetchExactMessage,
    });
    const res = response();
    await route('GET', EXACT_MESSAGE_ROUTE)({
      params: { sessionID: 'ses_1', messageID: 'msg_missing' },
      query: {},
      headers: {},
    }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe('not_found');
  });

  it('maps AbortError to 499 and does not fold it into upstream 502', async () => {
    const fetchExactMessage = vi.fn(async () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      fetchExactMessage,
    });
    const res = response();
    await route('GET', EXACT_MESSAGE_ROUTE)({
      params: { sessionID: 'ses_1', messageID: 'msg_1' },
      query: {},
      headers: {},
    }, res);
    expect(res.statusCode).toBe(499);
    expect(res.statusCode).not.toBe(502);
  });
});

describe('registerSessionTurnPageRoutes — real OpenCode.make + fake HTTP', () => {
  const jsonResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => body,
    text: async () => JSON.stringify(body ?? null),
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body ?? null)).buffer,
  });

  it('session.message MessageNotFoundError _tag maps to HTTP 404 via real client', async () => {
    const fetchImpl = vi.fn(async (url) => {
      const path = String(url);
      if (path.includes('/message/msg_missing')) {
        return jsonResponse(404, {
          _tag: 'MessageNotFoundError',
          sessionID: 'ses_1',
          messageID: 'msg_missing',
          message: 'Message not found',
        });
      }
      return jsonResponse(500, { _tag: 'UnknownError', message: 'unexpected' });
    });
    const { makeOpenCodeV2Client: realMake } = await vi.importActual('../opencode/v2-client.js');
    makeOpenCodeV2Client.mockImplementation(({ baseUrl, authHeaders }) =>
      realMake({ baseUrl, authHeaders, fetchImpl }));

    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({ Authorization: 'Basic test' }),
    });
    const res = response();
    await route('GET', EXACT_MESSAGE_ROUTE)({
      params: { sessionID: 'ses_1', messageID: 'msg_missing' },
      query: {},
      headers: {},
    }, res);

    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe('not_found');
    expect(fetchImpl).toHaveBeenCalled();
  });

  it('exact message serializes native assistant with reasoning strip and L1 slim', async () => {
    const nativeAssistant = {
      id: 'msg_a1',
      type: 'assistant',
      time: { created: 10, completed: 20 },
      agent: 'build',
      model: { providerID: 'openai', id: 'gpt' },
      tokens: { input: 3, output: 4, reasoning: 7 },
      content: [
        { type: 'reasoning', text: 'PRIVATE_CHAIN' },
        { type: 'text', text: 'hello-world' },
      ],
      // Host may still see legacy summary on some mirrors; L1 must slim it.
      summary: {
        diffs: [{
          file: 'a.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: 'PATCH_BODY_SHOULD_NOT_LEAVE',
        }],
      },
    };
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: nativeAssistant }));
    const { makeOpenCodeV2Client: realMake } = await vi.importActual('../opencode/v2-client.js');
    makeOpenCodeV2Client.mockImplementation(({ baseUrl, authHeaders }) =>
      realMake({ baseUrl, authHeaders, fetchImpl }));

    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
    });

    const stripped = response();
    await route('GET', EXACT_MESSAGE_ROUTE)({
      params: { sessionID: 'ses_1', messageID: 'msg_a1' },
      query: { includeReasoning: 'false' },
      headers: {},
    }, stripped);

    expect(stripped.statusCode).toBe(200);
    expect(stripped.body.info.id).toBe('msg_a1');
    expect(stripped.body.info.role).toBe('assistant');
    expect(stripped.body.info.content).toBeUndefined();
    expect(stripped.body.info.tokens.reasoning).toBe(7);
    expect(stripped.body.parts.every((part) => part.type !== 'reasoning')).toBe(true);
    expect(stripped.body.parts.some((part) => part.type === 'text' && part.text === 'hello-world')).toBe(true);
    expect(stripped.body.info.summary?.diffs?.[0]?.patch).toBeUndefined();
    expect(JSON.stringify(stripped.body)).not.toContain('PRIVATE_CHAIN');
    expect(JSON.stringify(stripped.body)).not.toContain('PATCH_BODY_SHOULD_NOT_LEAVE');
  });

  it('Changes L3 maps session.diff InvalidRequestError to 400 invalid_message, not upstream 502', async () => {
    const fetchImpl = vi.fn(async (url) => {
      const target = new URL(String(url));
      if (target.pathname === '/api/session/ses_1/diff' && target.searchParams.get('from') === 'msg_assistant') {
        return jsonResponse(400, {
          _tag: 'InvalidRequestError',
          message: 'Message msg_assistant is not a user message',
          field: 'from',
        });
      }
      return jsonResponse(500, { _tag: 'UnknownError', message: 'unexpected' });
    });
    const { makeOpenCodeV2Client: realMake } = await vi.importActual('../opencode/v2-client.js');
    makeOpenCodeV2Client.mockImplementation(({ baseUrl, authHeaders }) =>
      realMake({ baseUrl, authHeaders, fetchImpl }));

    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
      logger: { warn: vi.fn(), error: vi.fn() },
    });

    const invalid = response();
    await route('GET', CHANGES_ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { messageID: 'msg_assistant', file: 'notes.md' },
      headers: {},
    }, invalid);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body.code).toBe('invalid_message');
    expect(JSON.stringify(invalid.body)).not.toContain('not a user message');

    const failed = response();
    await route('GET', CHANGES_ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { messageID: 'msg_user', file: 'notes.md' },
      headers: {},
    }, failed);
    expect(failed.statusCode).toBe(502);
    expect(failed.body.error).toBe('upstream');
  });

  it('preserves abort from real client transport instead of 502', async () => {
    const fetchImpl = vi.fn(async () => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    });
    const { makeOpenCodeV2Client: realMake } = await vi.importActual('../opencode/v2-client.js');
    makeOpenCodeV2Client.mockImplementation(({ baseUrl, authHeaders }) =>
      realMake({ baseUrl, authHeaders, fetchImpl }));

    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      buildOpenCodeUrl: () => 'http://open.code/',
      getOpenCodeAuthHeaders: () => ({}),
    });
    const res = response();
    await route('GET', EXACT_MESSAGE_ROUTE)({
      params: { sessionID: 'ses_1', messageID: 'msg_1' },
      query: {},
      headers: {},
    }, res);
    expect(res.statusCode).toBe(499);
  });
});

describe('registerSessionTurnPageRoutes — changes API', () => {
  it('registers GET /api/yuri/sessions/:sessionID/changes', () => {
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      sessionChangesService: { loadChanges: vi.fn() },
    });
    expect(route('GET', CHANGES_ROUTE)).toEqual(expect.any(Function));
  });

  it('returns L2 file list without patch bodies when file is omitted', async () => {
    const loadChanges = vi.fn(async () => ({
      ok: true,
      body: {
        files: [{
          file: 'src/a.ts',
          status: 'modified',
          additions: 3,
          deletions: 1,
        }],
      },
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      sessionChangesService: { loadChanges },
    });
    const res = response();

    await route('GET', CHANGES_ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { messageID: 'msg_1', directory: '/repo' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(loadChanges).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'ses_1',
      messageID: 'msg_1',
      directory: '/repo',
      file: undefined,
    }));
    expect(res.body).toEqual({
      files: [{
        file: 'src/a.ts',
        status: 'modified',
        additions: 3,
        deletions: 1,
      }],
    });
    expect(JSON.stringify(res.body)).not.toContain('patch');
    expect(res.body.info).toBeUndefined();
    expect(res.body.parts).toBeUndefined();
  });

  it('returns L3 single-file diff when file is provided', async () => {
    const loadChanges = vi.fn(async () => ({
      ok: true,
      body: {
        diff: {
          file: 'src/a.ts',
          status: 'modified',
          additions: 3,
          deletions: 1,
          patch: '@@ -1 +1 @@\n+line',
        },
      },
    }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      sessionChangesService: { loadChanges },
    });
    const res = response();

    await route('GET', CHANGES_ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { messageID: 'msg_1', file: 'src/a.ts' },
      headers: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(loadChanges).toHaveBeenCalledWith(expect.objectContaining({
      file: 'src/a.ts',
    }));
    expect(res.body.diff.file).toBe('src/a.ts');
    expect(res.body.diff.patch).toContain('+line');
    expect(res.body.files).toBeUndefined();
  });

  it('rejects missing messageID and control-character file with 400', async () => {
    const loadChanges = vi.fn();
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      sessionChangesService: { loadChanges },
    });
    const handler = route('GET', CHANGES_ROUTE);

    const missing = response();
    await handler({
      params: { sessionID: 'ses_1' },
      query: {},
      headers: {},
    }, missing);
    expect(missing.statusCode).toBe(400);
    expect(missing.body.code).toBe('invalid_message');

    const badFile = response();
    await handler({
      params: { sessionID: 'ses_1' },
      query: { messageID: 'msg_1', file: 'src/\0evil.ts' },
      headers: {},
    }, badFile);
    expect(badFile.statusCode).toBe(400);
    expect(badFile.body.code).toBe('invalid_file');
    expect(loadChanges).not.toHaveBeenCalled();
  });

  it('maps change_not_found to HTTP 404 with stable code', async () => {
    const loadChanges = vi.fn(async () => ({ ok: false, error: 'change_not_found' }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      sessionChangesService: { loadChanges },
    });
    const res = response();
    await route('GET', CHANGES_ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { messageID: 'msg_1', file: 'missing.ts' },
      headers: {},
    }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({
      error: 'change file not found',
      code: 'change_not_found',
    });
  });

  it('maps aborted to HTTP 499', async () => {
    const loadChanges = vi.fn(async () => ({ ok: false, error: 'aborted' }));
    const { app, route } = registry();
    registerSessionTurnPageRoutes(app, {
      sessionTurnPageService: { loadPage: vi.fn() },
      sessionChangesService: { loadChanges },
    });
    const res = response();
    await route('GET', CHANGES_ROUTE)({
      params: { sessionID: 'ses_1' },
      query: { messageID: 'msg_1' },
      headers: {},
    }, res);
    expect(res.statusCode).toBe(499);
  });
});
