import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import { configuredTerminals, engineProvider, engines, externalTerminals, modelEngine } from './agent-turn.ts';
import { createEngineCatalog } from './engine-catalog.ts';

it('lists the nine terminal launchers and four additional ACP presets, with no guessed models', async () => {
  const catalog = createEngineCatalog(process.cwd(), async () => { throw new Error('no discovery on missing CLI'); }, async () => false);
  const { data } = await (await catalog(new Request('http://host/api/engines'))).json();
  expect(data.slice(0, 13).map((item: {id: string}) => item.id)).toEqual([
    'claude-code', 'codex', 'pi', 'omp', 'amp', 'opencode', 'devin', 'antigravity', 'grok', 'gemini', 'commandcode', 'cursor', 'dsh',
  ]);
  expect(data.filter((item: {available: boolean}) => item.available)).toEqual([{ id: 'opencode', name: 'OpenCode', available: true, models: [] }]);
  for (const id of engines) expect(modelEngine({ providerID: engineProvider(id) })).toBe(id);
  expect(modelEngine({ providerID: 'codex' })).toBeUndefined();
});

it('shares concurrent discovery, isolates project and Host, and retains the last good list on failed refresh', async () => {
  let calls = 0;
  let broken = false;
  const create = () => createEngineCatalog(process.cwd(), async () => {
    calls++;
    if (broken) throw new Error('private upstream data');
    return [{ id: 'a/b', name: 'A' }, { id: 'a/b', name: 'duplicate' }, { id: '__default__', name: 'duplicate' }];
  }, async command => command === 'codex');
  const catalog = create();
  const request = (params = '') => new Request(`http://host/api/engines?engine=codex${params}`);
  const results = await Promise.all(Array.from({length: 50}, () => catalog(request())));
  const expected = [{ id: '__default__', name: 'Default' }, { id: 'a/b', name: 'A' }];
  expect((await results[0]!.json()).data[0].models).toEqual(expected);
  await catalog(request());
  expect(calls).toBe(1);
  await create()(request());
  await catalog(request(`&directory=${encodeURIComponent(process.cwd() + '/other')}`));
  expect(calls).toBe(3);
  broken = true;
  const failure = await (await catalog(request('&refresh=1'))).json();
  expect(failure.data[0]).toMatchObject({ reason: 'model_discovery_failed', models: expected });
  expect(JSON.stringify(failure)).not.toContain('private upstream');
  expect((await catalog(request('&directory=../bad'))).status).toBe(400);
});

it('only accepts well-formed Host-defined ACP command entries with namespaced IDs', () => {
  const configured = configuredTerminals(JSON.stringify([
    { id: 'example', name: 'Example', command: 'example-cli', args: ['acp'] },
    { id: '../invalid', name: 'A', command: 'other' },
    { id: 'bad', name: 'B', command: 'other', args: [false] },
  ]));
  expect([...configured.keys()]).toEqual(['acp-example']);
  expect(configuredTerminals('{').size).toBe(0);
});

it('bounds simultaneous CLI discovery across separate workspaces without dropping entries', async () => {
  let running = 0;
  let peak = 0;
  let calls = 0;
  const catalog = createEngineCatalog(process.cwd(), async () => {
    calls++;
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setTimeout(resolve, 1));
    running--;
    return [];
  }, async () => true);
  await Promise.all(['one', 'two', 'three'].map(async dir => {
    const url = new URL('http://host/api/engines');
    url.searchParams.set('directory', path.resolve(dir));
    const result = await catalog(new Request(url));
    expect((await result.json()).data).toHaveLength(engines.length + 1);
  }));
  expect(peak).toBe(4);
  expect(calls).toBe(engines.length * 3);
});

it('removes stale options when the target CLI explicitly reports missing authentication', async () => {
  let loggedIn = true;
  const catalog = createEngineCatalog(process.cwd(), async () => {
    if (!loggedIn) throw new Error('Authentication required');
    return [{ id: 'a', name: 'A' }];
  }, async () => true);
  const request = () => new Request('http://host/api/engines?engine=cursor&refresh=1');
  expect((await (await catalog(request())).json()).data[0].available).toBe(true);
  loggedIn = false;
  expect((await (await catalog(request())).json()).data[0]).toMatchObject({ available: false, reason: 'authentication_required', models: [] });
});

it('keeps discovery side effects out of the project and removes the ACP probe directory', async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-project-'));
  const preset = externalTerminals.get('gemini')!;
  try {
    const probe = `
      const fs = require('node:fs');
      fs.writeFileSync('startup', 'started');
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const {id,method,params} = JSON.parse(line);
        if (method === 'initialize') console.log(JSON.stringify({id,result:{agentCapabilities:{}}}));
        if (method === 'session/new') {
          fs.writeFileSync(require('node:path').join(params.cwd, 'new-session'), 'created');
          console.log(JSON.stringify({id,result:{sessionId:'probe',models:{availableModels:[{modelId:params.cwd,name:process.env.PWD}]}}}));
        }
      });`;
    externalTerminals.set('gemini', { name: 'Gemini CLI', command: process.execPath, args: ['-e', probe] });
    const catalog = createEngineCatalog(project, undefined, async () => true);
    const { data } = await (await catalog(new Request('http://host/api/engines?engine=gemini'))).json();
    const model = data[0].models[1];
    expect(model.id).toEqual(model.name);
    expect(model.id).not.toEqual(project);
    await expect(fs.stat(model.id)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(project)).toEqual([]);
  } finally {
    externalTerminals.set('gemini', preset);
    await fs.rm(project, { recursive: true, force: true });
  }
});
