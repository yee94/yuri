import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listEngineModels } from './engine-models.ts';

type Engine = Parameters<typeof listEngineModels>[0];

async function withProjects(check: (a: string, b: string) => Promise<void>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'model-projects-')));
  const path = process.env.PATH;
  try {
    const a = join(base, 'a');
    const b = join(base, 'b');
    for (const dir of [a, b]) {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      mkdirSync(join(dir, '.codex'));
    }
    for (const command of ['claude', 'codex']) {
      writeFileSync(join(base, command), `#!/usr/bin/env node
        const send = frame => console.log(JSON.stringify(frame));
        if (process.env.PROJECT_MARKER || process.cwd().startsWith(${JSON.stringify(base)})) process.exit(2);
        require('node:readline').createInterface({input:process.stdin}).on('line', line => {
          const {id,method,request_id,request} = JSON.parse(line);
          if (request?.subtype === 'initialize') return send({type:'control_response',response:{request_id,subtype:'success',response:{models:[{value:'opus',displayName:'Opus'}]}}});
          if (method === 'initialize') return send({id,result:{}});
          if (method === 'initialized') return;
          if (method === 'model/list') return send({id,result:{data:[{model:'native',displayName:'Native'}]}});
          process.exit(3);
        });`, { mode: 0o700 });
    }
    process.env.PATH = base + delimiter + path;
    await check(a, b);
  } finally {
    process.env.PATH = path;
    rmSync(base, { recursive: true, force: true });
  }
}

async function probe(engine: Engine, script: string) {
  const project = mkdtempSync(join(tmpdir(), 'project-'));
  const bin = mkdtempSync(join(tmpdir(), 'models-bin-'));
  const command = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' }[engine];
  const path = process.env.PATH;
  try {
    writeFileSync(join(bin, command), `#!/usr/bin/env node
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.notEqual(fs.realpathSync(process.cwd()), fs.realpathSync(${JSON.stringify(project)}));
      fs.writeFileSync('probe-marker', 'temporary');
      const args = process.argv.slice(2);
      const send = frame => console.log(JSON.stringify(frame));
      const read = handler => require('node:readline').createInterface({input:process.stdin}).on('line', line => handler(JSON.parse(line)));
      ${script}
    `, { mode: 0o700 });
    process.env.PATH = bin + delimiter + path;
    return await listEngineModels(engine, project);
  } finally {
    process.env.PATH = path;
    const files = readdirSync(project);
    rmSync(project, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
    expect(files).toEqual([]);
  }
}

describe.skipIf(process.platform === 'win32')('CLI model discovery without generation', () => {
  it('merges two simultaneous Claude projects independently without running hooks or forwarding configuration', async () => {
    await withProjects(async (a, b) => {
      const marker = join(a, 'executed');
      for (const [dir, tag] of [[a, 'alpha'], [b, 'beta']]) {
        writeFileSync(join(dir, '.claude/settings.json'), JSON.stringify({
          model: 'overridden', availableModels: [`${tag}/extra`, 'opus'],
          hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${marker}` }] }] },
          env: { ANTHROPIC_AUTH_TOKEN: 'private', ANTHROPIC_BASE_URL: 'private', PROJECT_MARKER: 'private',
            ANTHROPIC_DEFAULT_OPUS_MODEL: `${tag}/opus`, ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: tag },
          modelPicker: { options: [{ model: 'custom[1m]', label: tag, description: 'private' }] },
        }));
        writeFileSync(join(dir, '.claude/settings.local.json'), JSON.stringify({ model: `${tag}/local`,
          env: { ANTHROPIC_CUSTOM_MODEL_OPTION: `${tag}/optional`, ANTHROPIC_MODEL: `${tag}/env` } }));
      }
      const results = await Promise.all([a, b].map(dir => listEngineModels('claude-code', dir)));
      for (const [i, tag] of ['alpha', 'beta'].entries()) {
        expect(results[i]).toEqual([
          { id: 'opus', name: `opus · ${tag}` }, { id: `${tag}/local`, name: `${tag}/local` },
          { id: `${tag}/opus`, name: tag }, { id: `${tag}/optional`, name: `${tag}/optional` },
          { id: `${tag}/env`, name: `${tag}/env` }, { id: `${tag}/extra`, name: `${tag}/extra` },
          { id: 'custom[1m]', name: tag },
        ]);
      }
      expect(existsSync(marker)).toBe(false);
    });
  });

  it('keeps Codex profiles, visible catalog entries and labels scoped to the project', async () => {
    await withProjects(async (a, b) => {
      for (const [dir, tag] of [[a, 'alpha'], [b, 'beta']]) {
        const catalog = join(dir, 'catalog.json');
        writeFileSync(join(dir, '.codex/config.toml'), `
          profile = 'active.v1'
          model = "overridden"
          model_catalog_json = "private.json"
          [profiles.other]
          model = 'private'
          [profiles."active.v1"]
          model = '${tag}/model' # selected
          model_catalog_json = ${JSON.stringify(dir === a ? '../catalog.json' : catalog)}
          instructions = ["""
          model = "private"
          model_catalog_json = 'private.json'
          """]
          [model_providers.custom]
          model = "private"
          env_key = "private"
        `);
        writeFileSync(catalog, JSON.stringify({ models: [
          { slug: 'shared', display_name: tag, visibility: 'list', description: 'private' },
          { slug: `${tag}/model` }, { slug: 'private', visibility: 'hide' }, { slug: 'private', visibility: 'none' },
        ] }));
      }
      const results = await Promise.all([a, b].map(dir => listEngineModels('codex', dir)));
      for (const [i, tag] of ['alpha', 'beta'].entries()) {
        expect(results[i]).toEqual([{ id: 'native', name: 'Native' }, { id: `${tag}/model`, name: `${tag}/model` }, { id: 'shared', name: tag }]);
      }
    });
  });

  it('ignores external catalogs, linked files and linked directories while retaining valid models', async () => {
    await withProjects(async (a, b) => {
      const outside = join(b, 'elsewhere.json');
      writeFileSync(outside, JSON.stringify({ models: [{ slug: 'outside' }], model: 'outside' }));
      symlinkSync(outside, join(a, '.codex/linked.json'));
      symlinkSync(b, join(a, '.codex/linked-dir'));
      linkSync(outside, join(a, '.codex/hard.json'));
      for (const catalog of [outside, '../../b/elsewhere.json', 'linked.json', 'linked-dir/elsewhere.json', 'hard.json']) {
        writeFileSync(join(a, '.codex/config.toml'), `model = "local"\nmodel_catalog_json = ${JSON.stringify(catalog)}`);
        expect(await listEngineModels('codex', a)).toEqual([{ id: 'native', name: 'Native' }, { id: 'local', name: 'local' }]);
      }
      symlinkSync(outside, join(a, '.claude/settings.local.json'));
      writeFileSync(join(a, '.claude/settings.json'), '{bad');
      expect(await listEngineModels('claude-code', a)).toEqual([{ id: 'opus', name: 'Opus' }]);
      rmSync(join(a, '.codex'), { recursive: true });
      writeFileSync(join(b, '.codex/config.toml'), 'model = "outside"');
      symlinkSync(join(b, '.codex'), join(a, '.codex'));
      expect(await listEngineModels('codex', a)).toEqual([{ id: 'native', name: 'Native' }]);
    });
  });

  it('reads Claude initialization only, preserving Magpie model IDs without account data', async () => {
    const models = await probe('claude-code', `
      assert(args.includes('--no-session-persistence'));
      assert(args.includes('--strict-mcp-config'));
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
      assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).disableAllHooks, true);
      read(frame => {
        assert.equal(frame.type, 'control_request');
        assert.equal(frame.request.subtype, 'initialize');
        send({type:'system', subtype:'ui_invalidate'});
        send({type:'control_response',response:{request_id:frame.request_id,subtype:'success',response:{account:{private:'hidden'},models:[
          {value:'default',displayName:'Default'},
          {value:'group/custom[1m]',displayName:'My model',resolvedModel:'other',description:'hidden'},
          {value:'group/custom[1m]',displayName:'duplicate'},
          {value:'other/custom[1m]',displayName:'My model'}
        ]}}});
      });`);
    expect(models).toEqual([{ id: 'group/custom[1m]', name: 'My model' }, { id: 'other/custom[1m]', name: 'My model' }]);
  });

  it('paginates Codex model/list and keeps the native model rather than the preset ID', async () => {
    const models = await probe('codex', `
      assert.deepEqual(args,['app-server']);
      const order = ['initialize','initialized','model/list','model/list'];
      read(({id,method,params}) => {
        assert.equal(method, order.shift());
        if (method === 'initialize') return send({id,result:{}});
        if (method === 'initialized') return;
        if (!params.cursor) return send({id,result:{data:[{id:'preset',model:'native',displayName:'A'},{model:'hidden',hidden:true}],nextCursor:'next'}});
        assert.equal(params.cursor,'next');
        send({id,result:{data:[{model:'second'}],nextCursor:null}});
      });`);
    expect(models).toEqual([{ id: 'native', name: 'A' }, { id: 'second', name: 'second' }]);
  });

  it('rejects incomplete pages without leaking provider diagnostics', async () => {
    await expect(probe('codex', `
      read(({id,method,params}) => {
        if (method === 'initialize') return send({id,result:{}});
        if (method === 'initialized') return;
        if (!params.cursor) return send({id,result:{data:[{model:'partial'}],nextCursor:'next'}});
        send({id,error:{message:'private diagnostic'}});
      });`)).rejects.toEqual(new Error('CLI model discovery failed'));
  });

  it('uses agy models directly and preserves reasoning-level variants', async () => {
    await expect(probe('antigravity', `
      assert.deepEqual(args,['models']);
      console.log('Fetching available models...');
      console.log('gemini-low\\tGemini (Low)');
      console.log('gemini-high\\tGemini (High)');
    `)).resolves.toEqual([{ id: 'gemini-low', name: 'Gemini (Low)' }, { id: 'gemini-high', name: 'Gemini (High)' }]);
  });

  it('rejects a failed agy command even if it printed partial output', async () => {
    await expect(probe('antigravity', `console.log('partial\\tA'); process.exitCode = 1;`)).rejects.toThrow('CLI model discovery failed');
  });
});
