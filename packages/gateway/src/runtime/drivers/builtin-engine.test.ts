import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { openSqliteDb } from '../../core/sqlite.ts';
import { createBuiltinEngine, type BuiltinCatalog, type TurnExecutor } from './builtin-engine.ts';

const noopBus = {
  publish: () => Effect.succeed({}),
} as never;

describe('builtin-engine read-only catalog & active session endpoints', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootEngine(options: { catalog?: BuiltinCatalog; turnExecutor?: TurnExecutor } = {}) {
    const db = await openSqliteDb(':memory:');
    const engine = createBuiltinEngine({
      db,
      bus: noopBus,
      instanceId: 'opencode:builtin',
      version: '2.2.1',
      directory: '/work/default',
      catalog: options.catalog,
      turnExecutor: options.turnExecutor,
    });
    cleanups.push(async () => {
      await engine.close();
      db.close();
    });
    return engine;
  }

  it('serves empty read-only catalog payloads for skill, reference, and websearch endpoints without 404', async () => {
    const engine = await bootEngine();

    const skillRes = await engine.fetch(new Request('http://opencode.internal/api/skill?directory=%2Fwork%2Fproj'));
    expect(skillRes.status).toBe(200);
    expect(await skillRes.json()).toEqual({ location: { directory: '/work/proj' }, data: [] });

    const refRes = await engine.fetch(new Request('http://opencode.internal/api/reference?location[directory]=%2Fwork%2Fproj'));
    expect(refRes.status).toBe(200);
    expect(await refRes.json()).toEqual({ location: { directory: '/work/proj' }, data: [] });

    const providersPluralRes = await engine.fetch(new Request('http://opencode.internal/api/websearch/providers'));
    expect(providersPluralRes.status).toBe(200);
    expect(await providersPluralRes.json()).toEqual({ location: { directory: '/work/default' }, data: [] });

    const providersSingularRes = await engine.fetch(new Request('http://opencode.internal/api/websearch/provider'));
    expect(providersSingularRes.status).toBe(200);
    expect(await providersSingularRes.json()).toEqual({ location: { directory: '/work/default' }, data: [] });

    const queryPathRes = await engine.fetch(
      new Request('http://opencode.internal/api/websearch/query?directory=%2Fwork%2Fproj', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'effect v4' }),
      }),
    );
    expect(queryPathRes.status).toBe(200);
    expect(await queryPathRes.json()).toEqual({
      location: { directory: '/work/proj' },
      data: { providerID: 'builtin', results: [] },
    });

    const protocolQueryRes = await engine.fetch(
      new Request('http://opencode.internal/api/websearch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'effect v4' }),
      }),
    );
    expect(protocolQueryRes.status).toBe(200);
    expect(await protocolQueryRes.json()).toEqual({
      location: { directory: '/work/default' },
      data: { providerID: 'builtin', results: [] },
    });
  });

  it('returns configured catalog skills, references, and websearchProviders when available', async () => {
    const engine = await bootEngine({
      catalog: {
        skills: [{ id: 'skill_1', name: 'deploy', description: 'Deploy helper', content: '# Deploy' }],
        references: [{ id: 'ref_1', name: 'docs', description: 'Repo docs' }],
        websearchProviders: [{ id: 'exa', name: 'Exa' }],
      },
    });

    const skills = (await (await engine.fetch(new Request('http://opencode.internal/api/skill'))).json()) as {
      data: unknown[];
    };
    expect(skills.data).toHaveLength(1);
    expect(skills.data[0]).toMatchObject({ id: 'skill_1', name: 'deploy' });

    const refs = (await (await engine.fetch(new Request('http://opencode.internal/api/reference'))).json()) as {
      data: unknown[];
    };
    expect(refs.data).toEqual([{ id: 'ref_1', name: 'docs', description: 'Repo docs' }]);

    const providers = (await (
      await engine.fetch(new Request('http://opencode.internal/api/websearch/providers'))
    ).json()) as { data: unknown[] };
    expect(providers.data).toEqual([{ id: 'exa', name: 'Exa' }]);
  });

  it('serves GET /api/session/active matching SessionActiveOutput when idle and running', async () => {
    let releaseTurn!: () => void;
    const engine = await bootEngine({
      turnExecutor: async () => {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
      },
    });

    const idleRes = await engine.fetch(new Request('http://opencode.internal/api/session/active'));
    expect(idleRes.status).toBe(200);
    expect(await idleRes.json()).toEqual({ data: {} });

    const created = (await (
      await engine.fetch(
        new Request('http://opencode.internal/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      )
    ).json()) as { data: { id: string } };

    await engine.fetch(
      new Request(`http://opencode.internal/api/session/${created.data.id}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      }),
    );

    const runningRes = await engine.fetch(new Request('http://opencode.internal/api/session/active'));
    expect(runningRes.status).toBe(200);
    expect(await runningRes.json()).toEqual({
      data: { [created.data.id]: { type: 'running' } },
    });

    releaseTurn();
    await engine.fetch(
      new Request(`http://opencode.internal/api/experimental/session/${created.data.id}/wait`, {
        method: 'POST',
      }),
    );

    const settledRes = await engine.fetch(new Request('http://opencode.internal/api/session/active'));
    expect(settledRes.status).toBe(200);
    expect(await settledRes.json()).toEqual({ data: {} });
  });

  it('moves a session on POST /api/session/:id/move and emits session.moved', async () => {
    const events: Array<{ type: string; directory?: string; properties: Record<string, unknown> }> = [];
    const db = await openSqliteDb(':memory:');
    const engine = createBuiltinEngine({
      db,
      bus: {
        publish: (event: { type: string; directory?: string; properties: Record<string, unknown> }) => {
          events.push(event);
          return Effect.succeed({});
        },
      } as never,
      instanceId: 'opencode:builtin',
      version: '2.2.1',
      directory: '/tmp/builtin-move-src',
    });
    cleanups.push(async () => {
      await engine.close();
      db.close();
    });
    const created = (await (
      await engine.fetch(
        new Request('http://opencode.internal/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Move me' }),
        }),
      )
    ).json()) as { data: { id: string } };

    const moveRes = await engine.fetch(
      new Request(`http://opencode.internal/api/session/${created.data.id}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ directory: '/tmp/builtin-move-dst', delivery: 'steer' }),
      }),
    );
    expect(moveRes.status).toBe(204);

    const fetched = (await (
      await engine.fetch(new Request(`http://opencode.internal/api/session/${created.data.id}`))
    ).json()) as { data: { location: { directory: string } } };
    expect(fetched.data.location.directory).toBe('/tmp/builtin-move-dst');
    expect(events.some((e) => e.type === 'session.moved' && e.directory === '/tmp/builtin-move-dst')).toBe(true);
  });
});
