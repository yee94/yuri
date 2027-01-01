import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../contracts.ts';
import { createConfig } from './index.ts';
import { parseYuriJsoncText } from './file-store.ts';
import { createTestNetwork, createTestReplica, makeIdentity } from './test-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeContext(deviceId = 'dev-a'): { context: Context; dir: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-swarm-config-')));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const self = makeIdentity(deviceId);
  return {
    dir,
    context: {
      network: createTestNetwork(self),
      replica: createTestReplica(),
      dataDir: dir,
    },
  };
}

describe('Y4 yuri.jsonc single commit entry, comment preservation, and recovery', () => {
  it('keeps OpenCode plugin syntax, order and inline comments through Swarm patches', async () => {
    const { context, dir } = makeContext();
    const cfg = createConfig(context, { configPath: path.join(dir, 'yuri.jsonc'), watchFile: false });
    cleanups.push(() => cfg.close());
    const original = `{
      "plugins": [
        "z-last", // first on this device
        "-blocked",
        { "package": "@demo/pkg@1", "options": { "theme": "dark" } },
      ],
      "projects": { "p": { "plugins": ["local-example"] } },
    }`;
    expect((await cfg.commitRawFile(original, 'array')).ok).toBe(true);
    expect(cfg.readRawFile().content).toBe(original);
    expect(cfg.getSnapshot().config.plugins.blocked?.enabled).toBe(false);
    expect(cfg.getSnapshot().config.plugins['demo-pkg']?.options).toEqual({ theme: 'dark' });
    expect((await cfg.patch({ scope: 'shared', operationId: 'add', changes: { plugins: {
      alpha: { package: 'alpha' }, blocked: { package: 'blocked', enabled: true },
    } } })).ok).toBe(true);
    const text = cfg.readRawFile().content;
    expect(text).toContain('// first on this device');
    expect(text.indexOf('z-last')).toBeLessThan(text.indexOf('alpha'));
    expect(text).toContain('"blocked"');
    expect(text).not.toContain('"enabled"');
    const roundTrip = parseYuriJsoncText(text);
    expect(roundTrip.ok && roundTrip.document.plugins).toEqual(cfg.getSnapshot().config.plugins);
    expect(roundTrip.ok && roundTrip.document.projects?.p?.plugins?.['local-example']?.package).toBe('local-example');
    for (const item of [null, 2, '-', { package: 'test', options: 'invalid' }, { package: 'test', token: 'private' }]) {
      expect((await cfg.commitRawFile(JSON.stringify({ plugins: [item] }), 'bad')).ok).toBe(false);
      expect(cfg.readRawFile().content).toBe(text);
    }
  });
  it('does not repeatedly stat a quiet workspace while the directory watcher is healthy', async () => {
    const { context, dir } = makeContext();
    const configPath = path.join(dir, 'yuri.jsonc');
    const config = createConfig(context, { configPath });
    cleanups.push(() => config.close());
    const stat = vi.spyOn(fs, 'statSync');
    try {
      await new Promise(resolve => setTimeout(resolve, 450));
      expect(stat.mock.calls.filter(([name]) => name === configPath)).toHaveLength(0);
    } finally { stat.mockRestore(); }
  });

  it('applies config.patch through unified commit entry, deduplicates operationId, and preserves JSONC comments', async () => {
    const { context, dir } = makeContext();
    const configPath = path.join(dir, 'spaces', 'acc-1', 'yuri', 'yuri.jsonc');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      `{\n  // user workspace comment\n  "version": 1,\n  "providers": {},\n  "plugins": {}\n}\n`,
      'utf8',
    );

    const cfg = createConfig(context, { watchFile: false });
    cleanups.push(() => cfg.close());

    const first = await cfg.patch({
      scope: 'shared',
      operationId: 'op-1',
      changes: {
        providers: {
          work: {
            baseURL: 'http://127.0.0.1:3425',
            apiKey: { secretRef: 'provider/work' },
          },
        },
        plugins: {
          'project-tools': {
            package: '@example/project-tools@1.4.0',
            enabled: true,
            options: { language: 'zh' },
          },
        },
      },
    });

    expect(first.ok).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(first.revision).toBeTruthy();

    // Replaying same operationId is idempotent and does not advance revision.
    const replay = await cfg.patch({
      scope: 'shared',
      operationId: 'op-1',
      changes: {
        providers: {
          work: {
            baseURL: 'http://127.0.0.1:3425',
            apiKey: { secretRef: 'provider/work' },
          },
        },
      },
    });
    expect(replay.ok).toBe(true);
    expect(replay.deduplicated).toBe(true);
    expect(replay.revision).toBe(first.revision);

    // JSONC comment is preserved on disk and matches desired schema.
    const onDisk = fs.readFileSync(configPath, 'utf8');
    expect(onDisk).toContain('// user workspace comment');
    expect(onDisk).toContain('"http://127.0.0.1:3425"');
    expect(onDisk).toContain('"secretRef": "provider/work"');

    // Reconciling unchanged file with same digest does not republish a new revision.
    const recon = await cfg.reconcileFile();
    expect(recon.changed).toBe(false);
    expect(cfg.getStatus().appliedRevision).toBe(first.revision);
  });

  it('rejects inline raw secrets in shared config without leaking sensitive values in errors', async () => {
    const { context } = makeContext();
    const cfg = createConfig(context, { watchFile: false });
    cleanups.push(() => cfg.close());

    const secretLeak = 'sk-live-super-secret-value-9999';
    const res = await cfg.patch({
      scope: 'shared',
      operationId: 'op-bad-secret',
      changes: {
        providers: {
          work: {
            baseURL: 'http://127.0.0.1:3425',
            // @ts-expect-error testing runtime rejection of raw string apiKey
            apiKey: secretLeak,
          },
        },
      },
    });

    expect(res.ok).toBe(false);
    expect(res.error?.field).toBe('providers.work.apiKey');
    expect(JSON.stringify(res)).not.toContain(secretLeak);
    expect(JSON.stringify(cfg.getStatus())).not.toContain(secretLeak);
  });

  it('keeps last valid config on external JSONC syntax error and does not overwrite unhandled external edits on restart', async () => {
    const { context, dir } = makeContext();
    const cfg = createConfig(context, { watchFile: false });
    const configPath = path.join(dir, 'spaces', 'acc-1', 'yuri', 'yuri.jsonc');

    const okRes = await cfg.patch({
      scope: 'shared',
      operationId: 'op-init',
      changes: {
        providers: {
          work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } },
        },
      },
    });
    expect(okRes.ok).toBe(true);

    // Corrupt yuri.jsonc externally with a raw secret inside broken syntax.
    const brokenContent = '{\n  "version": 1,\n  "providers": { "work": { "baseURL": "http://bad", "token": "sk-never-show" }\n';
    fs.writeFileSync(configPath, brokenContent, 'utf8');

    const badRecon = await cfg.reconcileFile();
    expect(badRecon.ok).toBe(false);
    expect(badRecon.error?.code).toBe('INVALID_JSONC');
    expect(JSON.stringify(badRecon)).not.toContain('sk-never-show');

    // Last valid provider config remains active.
    expect(cfg.getProvider('work')?.baseURL).toBe('http://127.0.0.1:3425');
    expect(cfg.getStatus().state).toBe('degraded');
    expect(cfg.getStatus().lastError?.code).toBe('INVALID_JSONC');
    // The broken external file was NOT silently overwritten.
    expect(fs.readFileSync(configPath, 'utf8')).toBe(brokenContent);
    await cfg.close();

    // User fixes the external edit while gateway is stopped, adding a new plugin.
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          version: 1,
          providers: { work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } } },
          plugins: { 'ext-tool': { package: '@example/ext-tool@1.0.0', enabled: true } },
        },
        null,
        2,
      ),
      'utf8',
    );

    // Restarting creates a new config instance on the same dataDir & replica: must ingest the external edit, not overwrite it!
    const cfg2 = createConfig(context, { watchFile: false });
    cleanups.push(() => cfg2.close());
    await cfg2.reconcileFile();
    expect(cfg2.getSnapshot().config.plugins['ext-tool']).toMatchObject({
      package: '@example/ext-tool@1.0.0',
      enabled: true,
    });
  });

  it('serves /api/yuri/swarm/config, /status, and /patch HTTP routes cleanly', async () => {
    const { context } = makeContext();
    const cfg = createConfig(context, { watchFile: false });
    cleanups.push(() => cfg.close());
    const caller = { principal: context.network.self, signal: new AbortController().signal };

    const patchRes = await cfg.handle(
      new Request('http://local/api/yuri/swarm/config/patch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'shared',
          operationId: 'http-op-1',
          changes: {
            providers: { work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } } },
          },
        }),
      }),
      caller,
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { ok: boolean; revision: string };
    expect(patchBody.ok).toBe(true);

    const getRes = await cfg.handle(new Request('http://local/api/yuri/swarm/config'), caller);
    expect(getRes.status).toBe(200);
    const snapshot = (await getRes.json()) as { config: { providers: Record<string, { baseURL: string }> } };
    expect(snapshot.config.providers.work?.baseURL).toBe('http://127.0.0.1:3425');

    const statusRes = await cfg.handle(new Request('http://local/api/yuri/swarm/config/status'), caller);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as { desiredRevision: string; appliedRevision: string; state: string };
    expect(status.desiredRevision).toBe(patchBody.revision);
    expect(status.appliedRevision).toBe(patchBody.revision);
    expect(status.state).toBe('synced');
  });

  it('watches yuri.jsonc for in-place and atomic-replace external edits, suppresses self-write echo, and handles A->B->A repeated digest', async () => {
    const { context, dir } = makeContext();
    const configPath = path.join(dir, 'spaces', 'acc-1', 'yuri', 'yuri.jsonc');

    let replicaWrites = 0;
    const baseWrite = context.replica.write.bind(context.replica);
    context.replica.write = async (scope, changes) => {
      replicaWrites += 1;
      return baseWrite(scope, changes);
    };

    const cfg = createConfig(context, { watchFile: true });
    cleanups.push(() => cfg.close());

    const changeEvents: string[] = [];
    cfg.subscribe((ev) => changeEvents.push(ev.appliedRevision));

    const first = await cfg.patch({
      scope: 'shared',
      operationId: 'watch-init',
      changes: { providers: { work: { baseURL: 'http://127.0.0.1:3425' } } },
    });
    const revAfterPatch = first.revision;
    const writesAfterPatch = replicaWrites;
    expect(writesAfterPatch).toBe(1);
    expect(changeEvents).toHaveLength(1);

    // Wait briefly to confirm self-write does NOT echo back into a second replica write or revision!
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(replicaWrites).toBe(writesAfterPatch);
    expect(cfg.getStatus().appliedRevision).toBe(revAfterPatch);
    expect(changeEvents).toHaveLength(1);

    // 1. In-place external edit (A)
    const contentA = `{\n  // state A\n  "version": 1,\n  "providers": {\n    "work": { "baseURL": "http://127.0.0.1:3425" }\n  },\n  "plugins": {\n    "watched": { "package": "@example/watched@1.0.0", "enabled": true }\n  }\n}\n`;
    fs.writeFileSync(configPath, contentA, 'utf8');
    await vi.waitFor(() => {
      expect(cfg.getSnapshot().config.plugins.watched?.package).toBe('@example/watched@1.0.0');
    });
    expect(cfg.getStatus().appliedRevision).not.toBe(revAfterPatch);

    // 2. Atomic-replace external edit (B: write temp + rename onto yuri.jsonc -> new inode!)
    const contentB = `{\n  // state B\n  "version": 1,\n  "providers": {\n    "work": { "baseURL": "http://127.0.0.1:3425" }\n  },\n  "plugins": {\n    "watched": { "package": "@example/watched@2.0.0", "enabled": true }\n  }\n}\n`;
    const tmpB = `${configPath}.ext-b.tmp`;
    fs.writeFileSync(tmpB, contentB, 'utf8');
    fs.renameSync(tmpB, configPath);
    await vi.waitFor(() => {
      expect(cfg.getSnapshot().config.plugins.watched?.package).toBe('@example/watched@2.0.0');
    });

    // 3. Revert back to exact contentA bytes (A -> B -> A, identical digest to step 1!)
    // Watcher MUST have re-attached to the new inode AND must NOT skip repeated digest via operationId dedup!
    fs.writeFileSync(configPath, contentA, 'utf8');
    await vi.waitFor(() => {
      expect(cfg.getSnapshot().config.plugins.watched?.package).toBe('@example/watched@1.0.0');
    });
  });

  it('auto-reconciles pre-existing unhandled external edits on startup and recovers from watch syntax/schema errors without overwriting', async () => {
    const { context, dir } = makeContext();
    const configPath = path.join(dir, 'spaces', 'acc-1', 'yuri', 'yuri.jsonc');

    const cfg1 = createConfig(context, { watchFile: false });
    await cfg1.patch({
      scope: 'shared',
      operationId: 'startup-init',
      changes: {
        providers: { work: { baseURL: 'http://127.0.0.1:3425' } },
      },
    });
    await cfg1.close();

    // External edit made while gateway is stopped.
    const preStartupExternal = `{\n  // edited offline\n  "version": 1,\n  "providers": { "work": { "baseURL": "http://127.0.0.1:3425" } },\n  "plugins": { "offline-add": { "package": "@example/offline@1.0.0", "enabled": true } }\n}\n`;
    fs.writeFileSync(configPath, preStartupExternal, 'utf8');

    // Starting cfg2 with watchFile: true must automatically reconcile the pre-existing edit WITHOUT calling reconcileFile() manually!
    const cfg2 = createConfig(context, { watchFile: true });
    cleanups.push(() => cfg2.close());

    await vi.waitFor(() => {
      expect(cfg2.getSnapshot().config.plugins['offline-add']?.package).toBe('@example/offline@1.0.0');
    });
    expect(fs.readFileSync(configPath, 'utf8')).toBe(preStartupExternal);

    // Introduce invalid secret via external edit -> degraded with redacted error, file preserved, last valid config kept.
    const badSecretFile = `{\n  "version": 1,\n  "providers": { "work": { "baseURL": "http://127.0.0.1:3425", "apiKey": "sk-watch-leak-99" } },\n  "plugins": { "offline-add": { "package": "@example/offline@1.0.0", "enabled": true } }\n}\n`;
    fs.writeFileSync(configPath, badSecretFile, 'utf8');
    await vi.waitFor(() => {
      expect(cfg2.getStatus().state).toBe('degraded');
      expect(cfg2.getStatus().lastError?.code).toBe('INLINE_SECRET_FORBIDDEN');
    });
    expect(JSON.stringify(cfg2.getStatus())).not.toContain('sk-watch-leak-99');
    expect(cfg2.getSnapshot().config.plugins['offline-add']?.package).toBe('@example/offline@1.0.0');
    expect(fs.readFileSync(configPath, 'utf8')).toBe(badSecretFile);

    // Fix the file back to preStartupExternal (same logical content as last valid!) -> clears lastError & returns to synced!
    fs.writeFileSync(configPath, preStartupExternal, 'utf8');
    await vi.waitFor(() => {
      expect(cfg2.getStatus().state).toBe('synced');
      expect(cfg2.getStatus().lastError).toBeUndefined();
    });
  });

  it('never drops immediate in-place A->B->A edits after atomic rename across concurrent workspaces with polling disabled', async () => {
    const contentA = `{\n  // state A\n  "version": 1,\n  "providers": {\n    "work": { "baseURL": "http://127.0.0.1:3425" }\n  },\n  "plugins": {\n    "watched": { "package": "@example/watched@1.0.0", "enabled": true }\n  }\n}\n`;
    const contentB = `{\n  // state B\n  "version": 1,\n  "providers": {\n    "work": { "baseURL": "http://127.0.0.1:3425" }\n  },\n  "plugins": {\n    "watched": { "package": "@example/watched@2.0.0", "enabled": true }\n  }\n}\n`;

    const runWorkspace = async () => {
      const { context, dir } = makeContext();
      const configPath = path.join(dir, 'spaces', 'acc-1', 'yuri', 'yuri.jsonc');
      const cfg = createConfig(context, { watchFile: true, watchPollIntervalMs: 0 });
      cleanups.push(() => cfg.close());

      await cfg.patch({
        scope: 'shared',
        operationId: 'watch-race-init',
        changes: { providers: { work: { baseURL: 'http://127.0.0.1:3425' } } },
      });

      fs.writeFileSync(configPath, contentA, 'utf8');
      await vi.waitFor(() => {
        expect(cfg.getSnapshot().config.plugins.watched?.package).toBe('@example/watched@1.0.0');
      });

      const tmpB = `${configPath}.ext-b.tmp`;
      fs.writeFileSync(tmpB, contentB, 'utf8');
      fs.renameSync(tmpB, configPath);
      await vi.waitFor(() => {
        expect(cfg.getSnapshot().config.plugins.watched?.package).toBe('@example/watched@2.0.0');
      });

      // Immediately write back state A in-place on the newly renamed inode (zero settle delay, polling disabled).
      fs.writeFileSync(configPath, contentA, 'utf8');
      await vi.waitFor(() => {
        expect(cfg.getSnapshot().config.plugins.watched?.package).toBe('@example/watched@1.0.0');
      });
    };

    await Promise.all(Array.from({ length: 8 }, () => runWorkspace()));
  });
});
