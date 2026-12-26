import { execFileSync } from 'node:child_process';
import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GatewayConfigLive } from '../../core/config.ts';
import { NativeEngineLive } from '../../core/native-engine.ts';
import { GatewayRouter } from '../../core/router.ts';
import { openSqliteDb, SqliteManagerLive } from '../../core/sqlite.ts';
import { isUnreadableGlobalGitConfigError } from './git-service.ts';
import { formatSettingsResponse } from '../config/service.ts';
import { createQuotaRegistry } from '../ops/quota-providers.ts';
import {
  WorkspaceConfigOps,
  WorkspaceConfigOpsLive,
  type WorkspaceConfigOpsRegistration,
} from './index.ts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-stream-e-')));
const dataDir = path.join(root, 'data');
const home = path.join(root, 'home');
const project = path.join(root, 'project');
const outside = path.join(root, 'outside');
const runtimeDir = path.join(root, 'runtime');
const opencodeDb = path.join(root, 'opencode.db');

let remoteInstance = 'instance-a';
let hostRevision = 1;
const upstreamCalls: string[] = [];
const publishedRemoteEvents: Array<{ type: string; targetHostId: string; properties: Record<string, unknown> }> = [];
let projectCatalogChanges = 0;
let upstreamSseAborted = false;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  upstreamCalls.push(`${url.host}${url.pathname}`);
  if (url.pathname === '/api/hosts/capabilities') {
    return Response.json({ protocol: 1, remoteProjects: true, instanceId: remoteInstance });
  }
  if (url.pathname === '/api/yuri/session-index') {
    return Response.json({
      available: true,
      revision: 7,
      pinnedSessionIds: ['ses_pin_1'],
      directories: [{ directory: '/remote/repo', lastSyncedAt: 1000, hasMore: false, sessions: [{ id: 'ses_pin_1', directory: '/remote/repo', title: 'Pinned', time: { created: 100, updated: 200 } }] }],
    });
  }
  if (url.pathname === '/api/yuri/session-unread') {
    return Response.json({ revision: 3, sessions: { ses_pin_1: { directory: '/remote/repo', unreadCount: 1, hasError: false, manual: false, revision: 3 } } });
  }
  if (url.pathname === '/api/session-folders/order') {
    return Response.json({ revision: 2, sessionOrderByScope: { '/remote/repo': ['ses_pin_1'] }, sessionOrderActivityByScope: { '/remote/repo': { ses_pin_1: 200 } } });
  }
  if (url.pathname === '/api/session-folders') {
    return Response.json({ version: 1, updatedAt: 200, collapsedFolderIds: [], foldersMap: {} });
  }
  if (url.pathname === '/api/event') {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          directory: '/remote/repo',
          payload: { type: 'session.text.delta', properties: { delta: 'OK' } },
        })}\n\n`));
        init?.signal?.addEventListener('abort', () => {
          upstreamSseAborted = true;
          try { controller.close(); } catch {}
        }, { once: true });
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  }
  if (url.host === 'localhost:5999') return new Response('<h1>preview</h1>', { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'max-age=3600' } });
  if (url.host === 'ollama.com') return new Response('Session usage 10% Weekly usage 20%');
  return Response.json({ remote: true });
}) as typeof fetch;

const router = new GatewayRouter();
router.use((ctx, next) =>
  next(ctx.headers.has('x-test-client')
    ? { ...ctx, auth: { authenticated: true, method: 'bearer', clientId: ctx.headers.get('x-test-client')! } }
    : ctx),
);

const runtime = ManagedRuntime.make(
  WorkspaceConfigOpsLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(NativeEngineLive, SqliteManagerLive).pipe(
        Layer.provideMerge(
          GatewayConfigLive({
            dataDir,
            runtime: 'test',
            opencodeWorkspaceDir: runtimeDir,
            remoteHostsAdapter: {
              listHosts: () => [{ id: 'h1', name: 'Remote', baseUrl: 'http://remote.test', revision: hostRevision }],
            },
          }),
        ),
      ),
    ),
  ),
);

let services: WorkspaceConfigOpsRegistration;

async function call(method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) {
  const response = await Effect.runPromise(
    router.handle(
      new Request(`http://gateway.test${url}`, {
        method,
        headers: { ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
    ),
  );
  const text = await response.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // non-JSON body
  }
  return { status: response.status, headers: response.headers, data, text };
}

const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' });
const query = (directory: string) => `directory=${encodeURIComponent(directory)}`;

beforeAll(async () => {
  for (const directory of [dataDir, home, project, outside, runtimeDir]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ projects: [{ id: 'p1', path: project }] }));
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(project, 'tracked.txt'), 'one\n');
  git('add', '.');
  git('commit', '-m', 'init');

  services = await runtime.runPromise(
    Effect.gen(function* () {
      const domain = yield* WorkspaceConfigOps;
      return domain.register(router, {
        fetchImpl: fakeFetch,
        publishRemoteHostEvent: (event) => {
          publishedRemoteEvents.push(event);
        },
        onProjectsChanged: () => {
          projectCatalogChanges += 1;
        },
        config: { version: '9.9.9-test', homeDir: home, opencodeConfigDir: path.join(home, '.config', 'opencode') },
        ops: {
          home,
          env: {},
          usageSources: () => (fs.existsSync(opencodeDb) ? [opencodeDb] : []),
          readCredentials: async () => ({ openrouter: { type: 'api', key: 'sk-super-secret' } }),
        },
      });
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('route table', () => {
  it('registers each method and pattern once', () => {
    const keys = router.listRoutes().map((r) => `${r.method} ${r.pattern}`);
    expect(keys.filter((key, index) => keys.indexOf(key) !== index)).toEqual([]);
  });
});

describe('workspace filesystem', () => {
  it('writes inside a registered project and rejects writes outside it', async () => {
    const inside = path.join(project, 'inside.txt');
    expect((await call('POST', '/api/fs/write', { path: inside, content: 'ok' })).status).toBe(200);
    expect(fs.readFileSync(inside, 'utf8')).toBe('ok');
    fs.rmSync(inside);

    const target = path.join(outside, 'blocked.txt');
    const rejected = await call('POST', '/api/fs/write', { path: target, content: 'no' });
    expect(rejected.status).toBeGreaterThanOrEqual(400);
    expect(rejected.status).toBeLessThan(500);
    expect(fs.existsSync(target)).toBe(false);

    fs.symlinkSync(outside, path.join(project, 'escape'));
    const viaLink = await call('POST', '/api/fs/write', { path: path.join(project, 'escape', 'link.txt'), content: 'no' });
    expect(viaLink.status).toBeGreaterThanOrEqual(400);
    expect(fs.existsSync(path.join(outside, 'link.txt'))).toBe(false);
    fs.rmSync(path.join(project, 'escape'));
  });

  it('honours an outside-file grant for ten minutes and only for that file', async () => {
    const target = path.join(outside, 'granted.txt');
    fs.writeFileSync(target, 'before');
    const grant = await services.fs.mintOutsideFileGrant(target, ['write']);
    const write = (file: string, content: string) =>
      call('POST', '/api/fs/write', { path: file, content, outsideFileGrant: grant.outsideFileGrant });

    expect((await write(target, 'after')).status).toBe(200);
    expect((await write(path.join(outside, 'other.txt'), 'x')).status).toBeGreaterThanOrEqual(400);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(grant.expiresAt + 1);
      expect((await write(target, 'late')).status).toBeGreaterThanOrEqual(400);
    } finally {
      vi.useRealTimers();
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('after');
  });

  it('finds, stats and fingerprints files through the native engine', async () => {
    const found = await call('GET', `/api/fs/find?${query(project)}&query=tracked`);
    expect(found.status).toBe(200);
    expect(found.data.files.map((f: { relativePath: string }) => f.relativePath)).toContain('tracked.txt');
    expect(found.data.data.map((f: { path: string }) => f.path)).toContain('tracked.txt');

    const foundByLocation = await call(
      'GET',
      `/api/fs/find?location%5Bdirectory%5D=${encodeURIComponent(project)}&query=tracked&type=file`,
    );
    expect(foundByLocation.status).toBe(200);
    expect(foundByLocation.data.data.map((f: { path: string }) => f.path)).toContain('tracked.txt');

    const stat = await call('GET', `/api/fs/stat?path=${encodeURIComponent(path.join(project, 'tracked.txt'))}&fingerprint=true`);
    expect(stat.status).toBe(200);
    expect(stat.text).toMatch(/[a-f0-9]{64}/);
  });
});

describe('workspace read boundary', () => {
  const secret = path.join(outside, 'secret.txt');
  const param = (name: string, value: string) => `${name}=${encodeURIComponent(value)}`;
  const owner = { 'x-test-client': 'client-1' };
  beforeAll(() => fs.writeFileSync(secret, 'outside-secret'));

  it('previews outside media and PDFs by exact path without granting directory or write access', async () => {
    for (const name of ['image-1.PNG', 'diagram.svg', 'movie.mp4', 'audio.mp3', 'report.pdf']) {
      const file = path.join(outside, name);
      fs.writeFileSync(file, 'preview');
      const query = param('path', file);
      expect((await call('GET', `/api/fs/stat?${query}`)).status).toBe(200);
      const raw = await call('GET', `/api/fs/raw?${query}`, undefined, { range: 'bytes=0-2' });
      expect(raw.status).toBe(206);
      expect(raw.text).toBe('pre');
      expect(raw.headers.get('etag')).toBeTruthy();
      if (name.endsWith('.svg')) expect(raw.headers.get('content-security-policy')).toContain('sandbox');
      expect((await call('POST', '/api/fs/write', { path: file, content: 'replace' })).status).toBe(403);
    }
    const disguised = path.join(outside, 'link.png');
    fs.symlinkSync(secret, disguised);
    const privateImage = path.join(dataDir, 'private.png');
    fs.writeFileSync(privateImage, 'private');
    for (const file of [disguised, privateImage]) {
      for (const route of ['stat', 'raw']) {
        expect((await call('GET', `/api/fs/${route}?${param('path', file)}`)).status).toBe(403);
      }
    }
  });

  it('rejects non-preview reads, serve, list and find outside the workspace, including through links', async () => {
    const link = path.join(project, 'secret-link');
    fs.symlinkSync(secret, link);
    try {
      for (const url of [
        `/api/fs/serve/${secret.slice(1)}`,
        `/api/fs/serve/${link.slice(1)}`,
        `/api/fs/read?${param('path', secret)}`,
        `/api/fs/read?${param('path', link)}&allowOutsideWorkspace=true`,
        `/api/fs/read?${param('path', path.join(outside, 'missing.txt'))}&optional=true`,
        `/api/fs/stat?${param('path', secret)}`,
        `/api/fs/raw?${param('path', secret)}`,
        `/api/fs/list?${param('path', outside)}`,
        `/api/fs/find?${query(outside)}&query=secret`,
      ]) {
        const response = await call('GET', url);
        expect([url, response.status, response.data.code]).toEqual([url, 403, 'outside_workspace']);
      }
      const search = await call('GET', `/api/fs/find?${query(project)}&query=outside-secret&content=true`);
      expect(search.status).toBe(200);
      expect(search.text).not.toContain('secret-link');
    } finally {
      fs.rmSync(link);
    }
    expect((await call('GET', `/api/fs/serve/${path.join(project, 'tracked.txt').slice(1)}`)).status).toBe(200);
    fs.writeFileSync(path.join(runtimeDir, 'note.txt'), 'note');
    expect((await call('GET', `/api/fs/read?${param('path', path.join(runtimeDir, 'note.txt'))}`)).text).toBe('note');
  });

  it('opens one outside file for the granted scopes only', async () => {
    const grant = await services.fs.mintOutsideFileGrant(secret, ['read']);
    const read = `/api/fs/read?${param('path', secret)}`;
    expect((await call('GET', `${read}&outsideFileGrant=${grant.outsideFileGrant}`)).text).toBe('outside-secret');
    expect((await call('GET', read, undefined, { 'x-yuri-outside-file-grant': grant.outsideFileGrant })).status).toBe(200);
    expect((await call('GET', `${read}&outsideFileGrant=forged`)).status).toBe(403);
    expect((await call('GET', `/api/fs/raw?${param('path', secret)}&outsideFileGrant=${grant.outsideFileGrant}`)).status).toBe(403);
    expect((await call('GET', `/api/fs/serve/${secret.slice(1)}?outsideFileGrant=${grant.outsideFileGrant}`)).status).toBe(403);
  });

  it('keeps data-dir secrets private even when a project contains the data dir', async () => {
    const before = (await services.settings.read()).projects;
    await services.settings.persist({ projects: [...(before as unknown[]), { id: 'wide', path: root }] });
    try {
      const settingsFile = path.join(dataDir, 'settings.json');
      for (const target of [settingsFile, path.join(dataDir, 'jwt-secret')]) {
        expect((await call('GET', `/api/fs/read?${param('path', target)}`)).status).toBe(403);
        expect((await call('GET', `/api/fs/serve/${target.slice(1)}`)).status).toBe(403);
      }
      expect((await call('POST', '/api/fs/write', { path: settingsFile, content: '{}' })).status).toBe(403);
      expect((await call('GET', `/api/fs/find?${query(root)}&query=settings.json`)).data.files).toEqual([]);
      const search = await call('GET', `/api/fs/find?${query(root)}&query=wide&content=true`);
      expect(search.text).not.toContain('settings.json');
    } finally {
      await services.settings.persist({ projects: before });
    }
  });

  it('rejects clone destinations and reveal targets outside the workspace', async () => {
    const destination = path.join(outside, 'clone');
    const clone = await call('POST', '/api/fs/clone', { remoteUrl: project, destinationPath: destination });
    expect([clone.status, clone.data.code]).toEqual([403, 'outside_workspace']);
    expect(fs.existsSync(destination)).toBe(false);
    const allowed = path.join(runtimeDir, 'clone');
    expect((await call('POST', '/api/fs/clone', { remoteUrl: project, destinationPath: allowed })).status).toBe(200);

    expect((await call('POST', '/api/fs/reveal', { path: project })).status).toBe(401);
    const reveal = await call('POST', '/api/fs/reveal', { path: secret }, owner);
    expect([reveal.status, reveal.data.code]).toEqual([403, 'outside_workspace']);
  });

  it('allows reading back temporary prompt attachments uploaded via PUT /api/fs/prompt-attachments', async () => {
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const sha256 = nodeCrypto.createHash('sha256').update(payload).digest('hex');
    const uploaded = await Effect.runPromise(
      router.handle(
        new Request('http://gateway.test/api/fs/prompt-attachments/temp-img-1?storage=temporary', {
          method: 'PUT',
          headers: {
            'content-type': 'image/png',
            'x-yuri-mime': 'image/png',
            'x-yuri-content-length': String(payload.length),
            'x-yuri-sha256': sha256,
            'x-yuri-filename': 'shot.png',
          },
          body: payload,
        }),
      ),
    );
    expect(uploaded.status).toBe(200);
    const body = (await uploaded.json()) as { success: boolean; path: string };
    expect(body.success).toBe(true);
    try {
      const statRes = await call('GET', `/api/fs/stat?${param('path', body.path)}`);
      expect(statRes.status).toBe(200);
      expect(statRes.data.isFile).toBe(true);
      const rawRes = await call('GET', `/api/fs/raw?${param('path', body.path)}`);
      expect(rawRes.status).toBe(200);
    } finally {
      fs.rmSync(body.path, { force: true });
    }
  });

  it('streams temporary prompt attachments, preserves safe filename extension, cleans up temp files on mismatch, and enforces 2 GiB cap', async () => {
    const payload = Buffer.from('PK\x03\x04remote-zip-content');
    const sha256 = nodeCrypto.createHash('sha256').update(payload).digest('hex');
    const uploaded = await Effect.runPromise(
      router.handle(
        new Request('http://gateway.test/api/fs/prompt-attachments/temp-zip-1?storage=temporary', {
          method: 'PUT',
          headers: {
            'content-type': 'application/zip',
            'x-yuri-mime': 'application/zip',
            'x-yuri-content-length': String(payload.length),
            'x-yuri-sha256': sha256,
            'x-yuri-filename': encodeURIComponent('归档 7.zip'),
          },
          body: payload,
        }),
      ),
    );
    expect(uploaded.status).toBe(200);
    const body = (await uploaded.json()) as { success: boolean; path: string; size: number; sha256: string };
    expect(body.success).toBe(true);
    expect(body.path.endsWith('.zip')).toBe(true);
    expect(body.size).toBe(payload.length);
    expect(body.sha256).toBe(sha256);
    try {
      expect(fs.readFileSync(body.path)).toEqual(payload);
    } finally {
      fs.rmSync(body.path, { force: true });
    }

    const tempRoot = path.join(os.tmpdir(), 'yuri-prompt-attachments');
    const beforeTmp = new Set(fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot).filter((f) => f.endsWith('.tmp')) : []);
    const badHash = await Effect.runPromise(
      router.handle(
        new Request('http://gateway.test/api/fs/prompt-attachments/temp-zip-bad?storage=temporary', {
          method: 'PUT',
          headers: {
            'content-type': 'application/zip',
            'x-yuri-content-length': String(payload.length),
            'x-yuri-sha256': '0'.repeat(64),
            'x-yuri-filename': 'bad.zip',
          },
          body: payload,
        }),
      ),
    );
    expect(badHash.status).toBe(400);
    const afterTmp = fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot).filter((f) => f.endsWith('.tmp')) : [];
    expect(afterTmp.filter((f) => !beforeTmp.has(f))).toEqual([]);

    const overTwoGib = await Effect.runPromise(
      router.handle(
        new Request('http://gateway.test/api/fs/prompt-attachments/temp-huge?storage=temporary', {
          method: 'PUT',
          headers: {
            'content-type': 'application/zip',
            'x-yuri-content-length': String(2 * 1024 * 1024 * 1024 + 1),
            'x-yuri-sha256': 'a'.repeat(64),
          },
          body: null,
        }),
      ),
    );
    expect(overTwoGib.status).toBe(413);
    expect((await overTwoGib.json() as { code?: string }).code).toBe('attachment_too_large');
  });

  it('allows reading temporary OpenCode output files via stat/read/raw while keeping serve restricted', async () => {
    const opencodeRoot = path.join(os.tmpdir(), 'opencode');
    fs.mkdirSync(opencodeRoot, { recursive: true });
    const opencodeDir = fs.mkdtempSync(path.join(opencodeRoot, 'yuri-test-'));
    const reportPath = path.join(opencodeDir, 'BASELINE_REPORT.md');
    fs.writeFileSync(reportPath, '# Baseline Report\n');
    try {
      const statRes = await call('GET', `/api/fs/stat?${param('path', reportPath)}`);
      expect(statRes.status).toBe(200);
      expect(statRes.data.isFile).toBe(true);
      const readRes = await call('GET', `/api/fs/read?${param('path', reportPath)}`);
      expect(readRes.status).toBe(200);
      expect(readRes.text).toBe('# Baseline Report\n');
      const rawRes = await call('GET', `/api/fs/raw?${param('path', reportPath)}`);
      expect(rawRes.status).toBe(200);
      expect(rawRes.text).toBe('# Baseline Report\n');
      const serveRes = await call('GET', `/api/fs/serve/${reportPath.slice(1)}`);
      expect([serveRes.status, serveRes.data.code]).toEqual([403, 'outside_workspace']);
    } finally {
      fs.rmSync(opencodeDir, { recursive: true, force: true });
    }
  });
});

describe('workspace git', () => {
  it('reports status and diff summary, then stages and commits', async () => {
    fs.writeFileSync(path.join(project, 'tracked.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(project, 'new file.txt'), 'new\n');

    const status = await call('GET', `/api/git/status?${query(project)}`);
    expect(status.status).toBe(200);
    expect(status.text).toContain('tracked.txt');
    expect(status.text).toContain('new file.txt');
    expect(status.data.diffStats?.['new file.txt']).toEqual({ insertions: 1, deletions: 0 });
    expect((await call('GET', `/api/git/diff-summary?${query(project)}`)).text).toContain('tracked.txt');
    const worktrees = await call('GET', `/api/git/worktrees?${query(project)}`);
    expect(worktrees.status).toBe(200);
    expect(worktrees.text).toContain('main');

    const staged = await call('POST', `/api/git/stage?${query(project)}`, { paths: ['tracked.txt', 'new file.txt'] });
    expect(staged.status).toBe(200);
    const committed = await call('POST', `/api/git/commit?${query(project)}`, { message: 'second; echo injected' });
    expect(committed.status).toBe(200);
    expect(git('log', '-1', '--format=%s').trim()).toBe('second; echo injected');
    expect(git('status', '--porcelain').trim()).toBe('');
  });

  it('counts untracked text file insertions in diffStats while skipping binary, empty, and symlink entries', async () => {
    const textPath = path.join(project, 'untracked-lines.txt');
    const noTrailPath = path.join(project, 'untracked-notrail.txt');
    const emptyPath = path.join(project, 'untracked-empty.txt');
    const binaryPath = path.join(project, 'untracked-bin.dat');
    const outsidePath = path.join(path.dirname(project), 'outside-untracked.txt');
    const symlinkPath = path.join(project, 'untracked-link.txt');
    fs.writeFileSync(textPath, 'alpha\nbeta\ngamma\n');
    fs.writeFileSync(noTrailPath, 'one\ntwo');
    fs.writeFileSync(emptyPath, '');
    fs.writeFileSync(binaryPath, Buffer.from([0x61, 0x00, 0x0a, 0x62]));
    fs.writeFileSync(outsidePath, 'secret1\nsecret2\n');
    fs.symlinkSync(outsidePath, symlinkPath);
    try {
      const status = await call('GET', `/api/git/status?${query(project)}`);
      expect(status.status).toBe(200);
      expect(status.data.diffStats?.['untracked-lines.txt']).toEqual({ insertions: 3, deletions: 0 });
      expect(status.data.diffStats?.['untracked-notrail.txt']).toEqual({ insertions: 2, deletions: 0 });
      expect(status.data.diffStats?.['untracked-empty.txt']).toBeUndefined();
      expect(status.data.diffStats?.['untracked-bin.dat']).toBeUndefined();
      expect(status.data.diffStats?.['untracked-link.txt']).toBeUndefined();

      const light = await call('GET', `/api/git/status?${query(project)}&mode=light`);
      expect(light.status).toBe(200);
      expect(light.data.diffStats).toBeUndefined();
    } finally {
      for (const file of [textPath, noTrailPath, emptyPath, binaryPath, symlinkPath, outsidePath]) {
        fs.rmSync(file, { force: true });
      }
    }
  });

  it('fast-paths nonexistent directories as non-git without returning 500', async () => {
    const missingDir = path.join(project, '__deleted_worktree_missing__');

    const light = await call('GET', `/api/git/status?${query(missingDir)}&mode=light`);
    expect(light.status).toBe(200);
    expect(light.data).toEqual({
      isGitRepository: false,
      files: [],
      branch: null,
      ahead: 0,
      behind: 0,
    });

    const full = await call('GET', `/api/git/status?${query(missingDir)}`);
    expect(full.status).toBe(200);
    expect(full.data.isGitRepository).toBe(false);

    const check = await call('GET', `/api/git/check?${query(missingDir)}`);
    expect(check.status).toBe(200);
    expect(check.data).toEqual({ isGitRepository: false });
  });

  it('detects unreadable global .gitconfig errors and preserves non-git empty branches', async () => {
    expect(
      isUnreadableGlobalGitConfigError(
        "warning: unable to access '/Users/example/.gitconfig': Operation not permitted\nfatal: unknown error occurred while reading the configuration files\n",
      ),
    ).toBe(true);
    expect(
      isUnreadableGlobalGitConfigError(
        "warning: unable to access '/home/example/.gitconfig': Permission denied\nfatal: unable to read config file '/home/example/.gitconfig': Permission denied\n",
      ),
    ).toBe(true);
    expect(isUnreadableGlobalGitConfigError('fatal: not a git repository (or any of the parent directories): .git\n')).toBe(false);

    const repoBranches = await call('GET', `/api/git/branches?${query(project)}`);
    expect(repoBranches.status).toBe(200);
    expect(repoBranches.data.current).toBeTruthy();
    expect(Array.isArray(repoBranches.data.all)).toBe(true);
    expect(repoBranches.data.all.length).toBeGreaterThan(0);

    const plainDir = path.join(root, 'plain-no-git');
    fs.mkdirSync(plainDir, { recursive: true });
    const plainBranches = await call('GET', `/api/git/branches?${query(plainDir)}`);
    expect(plainBranches.status).toBe(200);
    expect(plainBranches.data.all).toEqual([]);
    expect(plainBranches.data.current).toBe('');
  });

  it('discovers depth-1 child Git repositories under a non-Git parent without recursing and stops immediately on Git roots', async () => {
    const parent = path.join(root, 'multi-repo-parent');
    const repoA = path.join(parent, 'repo-a');
    const repoB = path.join(parent, 'repo-b');
    const hiddenRepo = path.join(parent, '.hidden-repo');
    const nodeModulesRepo = path.join(parent, 'node_modules', 'dep-repo');
    const nestedParent = path.join(parent, 'nested');
    const grandchildRepo = path.join(nestedParent, 'grandchild-repo');
    const fakeGitDir = path.join(parent, 'fake-git');
    const worktreeChild = path.join(parent, 'worktree-child');

    for (const dir of [repoA, repoB, hiddenRepo, nodeModulesRepo, grandchildRepo]) {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    }
    fs.mkdirSync(path.join(fakeGitDir, '.git'), { recursive: true }); // empty .git without HEAD
    fs.mkdirSync(worktreeChild, { recursive: true });
    fs.writeFileSync(path.join(worktreeChild, '.git'), `gitdir: ${path.join(repoA, '.git')}\n`);
    // Duplicate symlink pointing to repoA and ancestor cycle symlink pointing to parent.
    fs.symlinkSync(repoA, path.join(parent, 'repo-a-link'));
    fs.symlinkSync(parent, path.join(parent, 'self-link'));

    // Non-Git parent status returns immediate depth-1 child repos only (no recursion, no hidden/node_modules/fake/duplicates).
    const parentStatus = await call('GET', `/api/git/status?${query(parent)}`);
    expect(parentStatus.status).toBe(200);
    expect(parentStatus.data.isGitRepository).toBe(false);
    expect(parentStatus.data.subRepositories).toEqual([repoA, repoB, worktreeChild]);

    // Light mode stays lightweight and omits subRepositories scan.
    const parentLight = await call('GET', `/api/git/status?${query(parent)}&mode=light`);
    expect(parentLight.status).toBe(200);
    expect(parentLight.data.isGitRepository).toBe(false);
    expect(parentLight.data.subRepositories).toBeUndefined();

    // /api/git/repositories reports depth-1 child repos for non-Git parent.
    const parentRepos = await call('GET', `/api/git/repositories?${query(parent)}`);
    expect(parentRepos.status).toBe(200);
    expect(parentRepos.data).toEqual({
      isGitRepository: false,
      repositories: [repoA, repoB, worktreeChild],
    });

    // Nearest-first: if a directory itself is a Git repo (even with a nested child repo), stop immediately.
    const nestedInsideRepoA = path.join(repoA, 'inner-repo');
    fs.mkdirSync(nestedInsideRepoA, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: nestedInsideRepoA, stdio: 'pipe' });
    const repoARepos = await call('GET', `/api/git/repositories?${query(repoA)}`);
    expect(repoARepos.status).toBe(200);
    expect(repoARepos.data).toEqual({ isGitRepository: true, repositories: [repoA] });
    const repoAStatus = await call('GET', `/api/git/status?${query(repoA)}`);
    expect(repoAStatus.status).toBe(200);
    expect(repoAStatus.data.isGitRepository).toBe(true);
    expect(repoAStatus.data.subRepositories).toBeUndefined();
  });
});

describe('preview proxy', () => {
  it('requires the preview token and forces protective headers', async () => {
    const created = await call('POST', '/api/preview/targets', { url: 'http://localhost:5999' });
    expect(created.status).toBe(200);
    const base = created.data.proxyBasePath;
    expect((await call('GET', `${base}/index.html`)).status).toBe(403);

    const cookie = created.headers.get('set-cookie')!.split(';')[0]!;
    const proxied = await call('GET', `${base}/index.html`, undefined, { cookie });
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get('cache-control')).toBe('no-store');
    expect(proxied.headers.get('referrer-policy')).toBe('no-referrer');
    expect(proxied.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('refuses non-loopback targets', async () => {
    expect((await call('POST', '/api/preview/targets', { url: 'http://example.com' })).status).toBe(400);
  });
});

describe('config', () => {
  it('keeps every concurrent settings write and redacts secrets', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => services.settings.persist({ [`key${i}`]: i })));
    const stored = await services.settings.read();
    for (let i = 0; i < 8; i += 1) expect(stored[`key${i}`]).toBe(i);
    expect(stored.projects).toHaveLength(1);

    await services.settings.persist({ summaryCustomAPIToken: 'sk-do-not-leak' });
    const response = await call('GET', '/api/config/settings');
    expect(response.status).toBe(200);
    expect(response.text).not.toContain('sk-do-not-leak');
  });

  it('never returns host-owned secrets or unknown keys', async () => {
    await services.settings.persist({
      relaySigningKey: { privateJwk: { d: 'signing-private' } },
      relayEncryptionKey: { privateJwk: { d: 'encryption-private' } },
      privateRelay: { secret: 'relay-secret' },
      uiPasswordHash: 'password-hash',
      vapidPrivateKey: 'vapid-private',
      somethingUnknown: 'unknown-value',
      themeId: 'visible-theme',
    });
    for (const url of ['/api/config/settings', '/api/config/settings/bootstrap', '/api/config/settings?bootstrap=true']) {
      const response = await call('GET', url);
      expect(response.status).toBe(200);
      expect(response.data.themeId).toBe('visible-theme');
      expect(response.text).not.toMatch(/relaySigningKey|relayEncryptionKey|privateJwk|signing-private|encryption-private|relay-secret|password-hash|vapid-private|unknown-value/);
    }
    expect((await call('GET', '/api/config/settings')).data.hasSummaryCustomAPIToken).toBe(true);
    expect(formatSettingsResponse({})).toEqual({ projects: [] });
  });

  it('ignores writes to host-owned keys while persisting sanitized projects', async () => {
    const before = await services.settings.read();
    const response = await call('PUT', '/api/config/settings', {
      publicOrigin: 'https://evil.example', relaySigningKey: 'x', relayEncryptionKey: 'x',
      privateRelay: {}, remoteHosts: [], uiPasswordHash: 'x', passkeys: [], remoteClients: [], pairingTokens: [],
      themeId: 'written-theme',
      projects: [
        { id: 'proj-1', path: '/workspace/demo', label: 'Demo', unknownSecret: 'strip-me' },
        { id: 'proj-1', path: '/workspace/dup' },
        { id: '', path: '/workspace/invalid' },
      ],
    });
    expect(response.status).toBe(200);
    expect(response.data.projects).toEqual([{ id: 'proj-1', path: '/workspace/demo', label: 'Demo' }]);
    expect(await services.settings.read()).toEqual({
      ...before,
      themeId: 'written-theme',
      projects: [{ id: 'proj-1', path: '/workspace/demo', label: 'Demo' }],
    });
  });

  it('persists quota order and alert threshold across partial settings writes', async () => {
    const usageProviderOrder = ['google', 'magpie:host:claude', 'codex'];
    expect((await call('PUT', '/api/config/settings', { usageProviderOrder })).status).toBe(200);
    expect((await call('PUT', '/api/config/settings', { usageLowQuotaPercent: 30 })).status).toBe(200);
    expect((await call('GET', '/api/config/settings')).data).toMatchObject({ usageProviderOrder, usageLowQuotaPercent: 30 });
  });

  it('round-trips recent global searches so every client reads the same list', async () => {
    const written = await call('PUT', '/api/config/settings', { recentSearches: ['relay', '大搜'] });
    expect(written.status).toBe(200);
    expect(written.data.recentSearches).toEqual(['relay', '大搜']);
    expect((await call('GET', '/api/config/settings')).data.recentSearches).toEqual(['relay', '大搜']);
  });

  it('notifies project catalog changes from every settings writer, only when the catalog really changes', async () => {
    const start = projectCatalogChanges;
    await call('PUT', '/api/config/settings', { themeId: 'theme-only' });
    await services.settings.persist({ projects: (await services.settings.read()).projects });
    await services.settings.persist(() => ({}));
    expect(projectCatalogChanges).toBe(start);

    expect((await call('PUT', '/api/config/settings', { hubProjectLayout: { hubId: 'hub-1', order: ['b', 'a'], collapsed: {} } })).status).toBe(200);
    expect(projectCatalogChanges).toBe(start + 1);
    expect((await call('PUT', '/api/config/settings', { projectSortOrder: 'a-z' })).status).toBe(200);
    expect(projectCatalogChanges).toBe(start + 2);
    await services.settings.persist((current) => ({
      projects: [...(current.projects as unknown[]), { id: 'proj-new', path: '/workspace/new' }],
    }));
    expect(projectCatalogChanges).toBe(start + 3);
  });

  it('merges hubProjectLayout patches per project for the same hub and replaces across hubs', async () => {
    const put = (hubProjectLayout: unknown) => call('PUT', '/api/config/settings', { hubProjectLayout });
    await put({ hubId: 'hub-m', order: ['a', 'b', 'c'], collapsed: {} });
    await put({ hubId: 'hub-m', order: [], collapsed: { a: true } });
    const second = await put({ hubId: 'hub-m', order: [], collapsed: { b: true } });
    expect(second.data.hubProjectLayout).toEqual({ hubId: 'hub-m', order: ['a', 'b', 'c'], collapsed: { a: true, b: true } });
    const reordered = await put({ hubId: 'hub-m', order: ['c', 'b', 'a'], collapsed: {} });
    expect(reordered.data.hubProjectLayout).toEqual({ hubId: 'hub-m', order: ['c', 'b', 'a'], collapsed: { a: true, b: true } });
    const otherHub = await put({ hubId: 'hub-n', order: [], collapsed: { z: true } });
    expect(otherHub.data.hubProjectLayout).toEqual({ hubId: 'hub-n', order: [], collapsed: { z: true } });
  });

  it('merges session promotions across clients without replaying activity after manual project moves', async () => {
    const hubId = services.remoteHosts.hubId;
    const put = (patch: unknown) => call('PUT', '/api/config/settings', patch);
    const move = (order: string[]) => put({ projectSortOrder: 'manual', hubProjectLayout: { hubId, order, collapsed: { b: true } } });
    const promote = (activity: Record<string, number>) => put({ promoteProjects: { activity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      await move(['a', 'b', 'c', 'd']);
      clock.mockReturnValue(2000);
      await Promise.all([promote({ d: 1500 }), promote({ c: 1200 })]);
      const start = projectCatalogChanges;
      await promote({ c: 1100, d: 1500 });
      expect(projectCatalogChanges).toBe(start);
      expect((await call('GET', '/api/config/settings')).data.hubProjectLayout).toEqual({ hubId, order: ['d', 'c', 'a', 'b'], collapsed: { b: true } });
      await move(['b', 'a', 'd', 'c']);
      clock.mockReturnValue(3000);
      await put({ hubProjectLayout: { hubId, order: [], collapsed: { c: true } } });
      expect((await promote({ c: 1500, d: 2500 })).data.hubProjectLayout).toEqual({ hubId, order: ['d', 'b', 'a', 'c'], collapsed: { b: true, c: true } });
      await put({ projectSortOrder: 'a-z' });
      expect((await promote({ c: 2900 })).data.hubProjectLayout).toMatchObject({ order: ['d', 'b', 'a', 'c'] });
    } finally {
      clock.mockRestore();
    }
  });

  it('resolves custom provider protocol URLs', async () => {
    const { resolveCustomProviderURL, customProviderProtocols } = await import('../config/service.ts');
    const pkg = customProviderProtocols[0]!.package;
    expect(resolveCustomProviderURL('https://api.example.com', pkg)?.requestURL).toBe('https://api.example.com/v1/chat/completions');
    expect(resolveCustomProviderURL('https://api.example.com/custom#', pkg)?.requestURL).toBe('https://api.example.com/custom/chat/completions');
    expect(resolveCustomProviderURL('ftp://api.example.com', pkg)).toBeNull();
  });

  it('falls back to the global provider catalog with partial=true when a cold directory returns empty providers', async () => {
    const { createConfigService } = await import('../config/service.ts');
    const coldRouter = new GatewayRouter();
    const seenPaths: string[] = [];
    let warmDirectory = false;
    const configService = createConfigService({
      config: {
        dataDir,
        settingsPath: path.join(dataDir, 'settings.json'),
        runtime: 'test',
        opencodeWorkspaceDir: runtimeDir,
      } as never,
      settings: services.settings,
      homeDir: home,
      opencodeConfigDir: path.join(home, '.config', 'opencode'),
      runtimeRequest: async (reqPath) => {
        seenPaths.push(reqPath);
        const scoped = reqPath.includes('location%5Bdirectory%5D=');
        if (scoped && !warmDirectory) return Response.json({ data: [] });
        if (reqPath.startsWith('/api/provider')) {
          return Response.json({ data: [{ id: 'anthropic', name: 'Anthropic' }] });
        }
        if (reqPath.startsWith('/api/model')) {
          return Response.json({ data: [{ id: 'claude-sonnet', providerID: 'anthropic', name: 'Claude Sonnet' }] });
        }
        return Response.json({ data: [] });
      },
    });
    configService.register(coldRouter);

    const coldRes = await Effect.runPromise(
      coldRouter.handle(new Request(`http://gateway.test/api/config/catalog/providers?directory=${encodeURIComponent(project)}`)),
    );
    expect(coldRes.status).toBe(200);
    expect(await coldRes.json()).toEqual({
      schemaVersion: 1,
      partial: true,
      providers: [{ id: 'anthropic', name: 'Anthropic', models: { 'claude-sonnet': { id: 'claude-sonnet', providerID: 'anthropic', name: 'Claude Sonnet' } } }],
    });
    expect(seenPaths).toContain('/api/provider');
    expect(seenPaths).toContain('/api/model');

    seenPaths.length = 0;
    warmDirectory = true;
    const warmRes = await Effect.runPromise(
      coldRouter.handle(new Request(`http://gateway.test/api/config/catalog/providers?directory=${encodeURIComponent(project)}`)),
    );
    expect(warmRes.status).toBe(200);
    expect(await warmRes.json()).toEqual({
      schemaVersion: 1,
      providers: [{ id: 'anthropic', name: 'Anthropic', models: { 'claude-sonnet': { id: 'claude-sonnet', providerID: 'anthropic', name: 'Claude Sonnet' } } }],
    });
    expect(seenPaths).not.toContain('/api/provider');

    // Cold directory that returns provider shells with empty models or fails 502 also falls back to global catalog.
    let mode: 'empty-models' | 'error' = 'empty-models';
    const fallbackRouter = new GatewayRouter();
    createConfigService({
      config: {
        dataDir,
        settingsPath: path.join(dataDir, 'settings.json'),
        runtime: 'test',
        opencodeWorkspaceDir: runtimeDir,
      } as never,
      settings: services.settings,
      homeDir: home,
      opencodeConfigDir: path.join(home, '.config', 'opencode'),
      runtimeRequest: async (reqPath) => {
        const scoped = reqPath.includes('location%5Bdirectory%5D=');
        if (scoped && mode === 'error') return new Response('cold', { status: 502 });
        if (reqPath.startsWith('/api/provider')) {
          return Response.json({ data: [{ id: 'anthropic', name: 'Anthropic' }] });
        }
        if (reqPath.startsWith('/api/model')) {
          return Response.json({
            data: scoped && mode === 'empty-models'
              ? []
              : [{ id: 'claude-sonnet', providerID: 'anthropic', name: 'Claude Sonnet' }],
          });
        }
        return Response.json({ data: [] });
      },
    }).register(fallbackRouter);

    for (const nextMode of ['empty-models', 'error'] as const) {
      mode = nextMode;
      const res = await Effect.runPromise(
        fallbackRouter.handle(new Request(`http://gateway.test/api/config/catalog/providers?directory=${encodeURIComponent(project)}`)),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        schemaVersion: 1,
        partial: true,
        providers: [{ id: 'anthropic', name: 'Anthropic', models: { 'claude-sonnet': { id: 'claude-sonnet', providerID: 'anthropic', name: 'Claude Sonnet' } } }],
      });
    }
  });

  it('returns per-provider ProviderSources map with origin, files, and safe auth projection', async () => {
    const { createConfigService } = await import('../config/service.ts');
    const sourceRouter = new GatewayRouter();
    const isolatedConfigDir = path.join(root, 'provider-sources-config');
    fs.mkdirSync(isolatedConfigDir, { recursive: true });
    const userConfigPath = path.join(isolatedConfigDir, 'opencode.json');
    fs.writeFileSync(userConfigPath, JSON.stringify({ providers: { deepseek: { name: 'DeepSeek' } } }));
    const configService = createConfigService({
      config: {
        dataDir,
        settingsPath: path.join(dataDir, 'settings.json'),
        runtime: 'test',
        opencodeWorkspaceDir: runtimeDir,
      } as never,
      settings: services.settings,
      homeDir: home,
      opencodeConfigDir: isolatedConfigDir,
      runtimeRequest: async (reqPath) => {
        if (reqPath.startsWith('/api/provider')) {
          return Response.json({
            data: [
              { id: 'magpie-auto', name: 'Magpie Auto', integrationID: 'magpie-auto' },
              { id: 'deepseek', name: 'DeepSeek', integrationID: 'deepseek' },
              { id: 'openai', name: 'OpenAI', integrationID: 'openai' },
            ],
          });
        }
        if (reqPath.startsWith('/api/integration')) {
          return Response.json({
            data: [
              { id: 'magpie-auto', connections: [] },
              { id: 'deepseek', connections: [{ type: 'credential', id: 'cred-1', method: 'key' }] },
              { id: 'openai', connections: [{ type: 'credential', id: 'cred-2', method: 'oauth' }] },
            ],
          });
        }
        return Response.json({ data: [] });
      },
    });
    configService.register(sourceRouter);

    const res = await Effect.runPromise(
      sourceRouter.handle(new Request(`http://gateway.test/api/config/providers/sources?directory=${encodeURIComponent(project)}`)),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body['magpie-auto']).toEqual({
      auth: { exists: false },
      user: { exists: false, path: null },
      project: { exists: false, path: null },
      custom: { exists: false, path: null },
      files: [],
      origin: 'runtime',
    });
    expect(body.deepseek).toEqual({
      auth: { exists: true, type: 'api' },
      user: { exists: true, path: userConfigPath },
      project: { exists: false, path: null },
      custom: { exists: false, path: null },
      files: [{ scope: 'user', path: userConfigPath }],
      origin: 'config',
    });
    expect(body.openai).toEqual({
      auth: { exists: true, type: 'oauth' },
      user: { exists: false, path: null },
      project: { exists: false, path: null },
      custom: { exists: false, path: null },
      files: [],
      origin: 'runtime',
    });
  });

  it('returns name-keyed metadata maps for agents/commands, catalog arrays for commands, skill sources.md content, and ttsModels in dictation status', async () => {
    const agentsMeta = await call('POST', '/api/config/agents/metadata', { names: ['build', 'plugin:custom/agent', 'build'] });
    expect(agentsMeta.status).toBe(200);
    expect(Array.isArray(agentsMeta.data.agents)).toBe(false);
    expect(agentsMeta.data.agents.build).toMatchObject({ name: 'build', isBuiltIn: true });
    expect(agentsMeta.data.agents['plugin:custom/agent']).toMatchObject({ name: 'plugin:custom/agent', isBuiltIn: true });

    const commandsMeta = await call('POST', '/api/config/commands/metadata', { names: ['init'] });
    expect(commandsMeta.status).toBe(200);
    expect(Array.isArray(commandsMeta.data.commands)).toBe(false);
    expect(commandsMeta.data.commands.init).toMatchObject({ name: 'init', isBuiltIn: true });

    const { createConfigService } = await import('../config/service.ts');
    const catalogRouter = new GatewayRouter();
    createConfigService({
      config: {
        dataDir,
        settingsPath: path.join(dataDir, 'settings.json'),
        runtime: 'test',
        opencodeWorkspaceDir: runtimeDir,
      } as never,
      settings: services.settings,
      homeDir: home,
      opencodeConfigDir: path.join(home, '.config', 'opencode'),
      runtimeRequest: async (reqPath) => {
        if (reqPath.startsWith('/api/command')) {
          return Response.json({
            data: [
              { name: 'init', description: 'guided setup' },
              { name: 'skip-skill', source: 'skill' },
            ],
          });
        }
        return Response.json({ data: [] });
      },
    }).register(catalogRouter);
    const catalogRes = await Effect.runPromise(
      catalogRouter.handle(
        new Request('http://gateway.test/api/config/commands/metadata', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ catalog: true }),
        }),
      ),
    );
    expect(catalogRes.status).toBe(200);
    const catalogBody = await catalogRes.json() as { commands: Array<{ name: string; isBuiltIn: boolean }> };
    expect(catalogBody.commands).toEqual([
      expect.objectContaining({ name: 'init', description: 'guided setup', isBuiltIn: true }),
    ]);

    const skillDir = path.join(home, '.config', 'opencode', 'skills', 'demo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    try {
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo desc\n---\nFollow these steps.\n');
      const skillRes = await call('GET', '/api/config/skills/demo-skill');
      expect(skillRes.status).toBe(200);
      expect(skillRes.data.sources.md).toMatchObject({
        exists: true,
        name: 'demo-skill',
        description: 'Demo desc',
        instructions: 'Follow these steps.\n',
      });
    } finally {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }

    const dictationRes = await call('GET', '/api/dictation/status?provider=local');
    expect(dictationRes.status).toBe(200);
    expect(dictationRes.data).toMatchObject({ provider: 'local', available: false, models: [], ttsModels: [] });
  });

  it('applies native agent mutations as OpenCode fields without persisting the transport envelope', async () => {
    const configDir = path.join(home, '.config', 'opencode');
    const agentFile = path.join(configDir, 'agents', 'probe.md');
    const configFile = path.join(configDir, 'opencode.json');
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, '---\nmodel: old/model\nvariant: high\n---\nOriginal prompt\n');
    try {
      const patched = await call('PATCH', '/api/config/agents/probe', { native: { model: 'new/model#low' }, scope: 'user' });
      expect(patched.status).toBe(200);
      expect((await call('GET', '/api/config/agents/probe/config')).data).toEqual({
        source: 'md',
        scope: 'user',
        config: { model: 'new/model#low', system: 'Original prompt' },
      });

      expect((await call('PATCH', '/api/config/agents/probe', { native: { model: null, system: null }, scope: 'user' })).status).toBe(200);
      expect(fs.readFileSync(agentFile, 'utf8')).toBe('');

      expect((await call('PATCH', '/api/config/agents/explore', { native: { model: 'p/m#v' }, scope: 'user' })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).agents).toEqual({ explore: { model: 'p/m#v' } });
      expect((await call('PATCH', '/api/config/agents/explore', { native: { system: null }, scope: 'user' })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).agents).toEqual({ explore: { model: 'p/m#v' } });

      expect((await call('POST', '/api/config/agents/created', { native: { mode: 'subagent', model: 'p/m', system: 'Body' }, scope: 'user' })).status).toBe(200);
      expect(fs.readFileSync(path.join(configDir, 'agents', 'created.md'), 'utf8')).toBe('---\nmode: subagent\nmodel: p/m\n---\nBody');

      fs.writeFileSync(agentFile, '---\nmodel: old/model\nnative:\n  model: lost/model\nscope: user\n---\nPrompt');
      expect((await call('PATCH', '/api/config/agents/probe', { native: { model: 'kept/model' }, scope: 'user' })).status).toBe(200);
      expect(fs.readFileSync(agentFile, 'utf8')).toBe('---\nmodel: kept/model\n---\nPrompt');
    } finally {
      fs.rmSync(path.join(configDir, 'agents'), { recursive: true, force: true });
      fs.rmSync(configFile, { force: true });
    }
  });
});

describe('remote hosts', () => {
  const proxy = (headers: Record<string, string> = {}) => call('GET', '/api/hosts/h1/api/session', undefined, headers);

  it('lists idle saved hosts as available so clients can select and connect them', async () => {
    const before = await call('GET', '/api/hosts');
    expect(before.status).toBe(200);
    expect(before.data.supported).toBe(true);
    expect(before.data.hosts).toEqual([
      expect.objectContaining({ id: 'h1', name: 'Remote', source: 'direct', state: 'idle', available: true }),
    ]);
  });

  it('rejects unauthenticated callers', async () => {
    expect((await proxy()).status).toBe(401);
  });

  it('pins the instance and never forwards or falls back on a mismatch', async () => {
    const client = { 'x-test-client': 'client-1' };
    expect((await proxy({ ...client, 'x-yuri-target-instance': 'instance-a' })).data).toEqual({ remote: true });

    const afterConnect = await call('GET', '/api/hosts');
    expect(afterConnect.data.hosts).toEqual([
      expect.objectContaining({
        id: 'h1',
        state: 'connected',
        available: true,
        instanceId: 'instance-a',
        scopeGeneration: expect.any(String),
        generation: expect.any(String),
      }),
    ]);

    // Aggregated /summaries returns live session-index, pins, unread, order, and folders in a single Hub round-trip.
    const summaries = await call('GET', '/api/hosts/h1/summaries', undefined, {
      ...client,
      'x-yuri-target-instance': 'instance-a',
    });
    expect(summaries.status).toBe(200);
    expect(summaries.data).toMatchObject({
      hostId: 'h1',
      stale: false,
      revision: 7,
      pinnedSessionIds: ['ses_pin_1'],
      unread: { revision: 3, sessions: { ses_pin_1: { unreadCount: 1 } } },
      order: { revision: 2, sessionOrderByScope: { '/remote/repo': ['ses_pin_1'] } },
      folders: { version: 1, collapsedFolderIds: [] },
    });
    expect(summaries.data.directories).toHaveLength(1);

    // Verify content lease returns channelId + readyGeneration, forwards upstream SSE events, and cleans up on DELETE.
    publishedRemoteEvents.length = 0;
    upstreamSseAborted = false;
    const sub = await call('POST', '/api/hosts/h1/subscriptions', { directory: '/remote/repo', sessionId: 'ses_1' }, {
      ...client,
      'x-yuri-target-instance': 'instance-a',
    });
    expect(sub.status).toBe(200);
    expect(sub.data).toEqual({
      id: expect.any(String),
      channelId: expect.any(String),
      readyGeneration: expect.any(String),
    });
    await new Promise((r) => setTimeout(r, 30));
    const hostEvents = publishedRemoteEvents.filter((e) => e.type === 'yuri:host-event');
    expect(hostEvents.some((e) => (e.properties.payload as { type?: string })?.type === 'yuri:content-ready')).toBe(true);
    expect(hostEvents.some((e) => (e.properties.payload as { type?: string })?.type === 'session.text.delta')).toBe(true);
    const delSub = await call('DELETE', `/api/hosts/h1/subscriptions/${encodeURIComponent(sub.data.id)}`, undefined, client);
    expect(delSub.status).toBe(200);
    expect(upstreamSseAborted).toBe(true);

    upstreamCalls.length = 0;
    const wrongTarget = await proxy({ ...client, 'x-yuri-target-instance': 'instance-b' });
    expect(wrongTarget.status).toBe(409);
    expect(wrongTarget.data.code).toBe('remote_instance_mismatch');
    expect(upstreamCalls).toEqual([]);

    remoteInstance = 'instance-b';
    hostRevision += 1;
    const replaced = await proxy(client);
    expect(replaced.status).toBe(409);
    expect(upstreamCalls).toEqual(['remote.test/api/hosts/capabilities']);

    const afterMismatch = await call('GET', '/api/hosts');
    expect(afterMismatch.data.hosts).toEqual([
      expect.objectContaining({
        id: 'h1',
        state: 'incompatible',
        available: true,
        lastError: { code: 'remote_instance_mismatch', message: 'remote_instance_mismatch' },
      }),
    ]);
  });
});

describe('quota', () => {
  it('projects the display email from the quota response without exposing credential fields', async () => {
    const registry = createQuotaRegistry({ home: root, env: {}, readManaged: () => null, writeManaged: () => {},
      readCredentials: async () => ({ openai: { access: 'fixture-credential', accountId: 'internal-id' } }),
      fetchImpl: (async () => Response.json({ email: ' demo@example.com ', account_id: 'internal-id' })) as typeof fetch,
    });
    const result = await registry.find(provider => provider.id === 'codex')!.fetchQuota();
    expect(result.usage).toEqual({ windows: {}, accountLabel: 'demo@example.com' });
    expect(JSON.stringify(result)).not.toMatch(/fixture-credential|internal-id/);
  });

  it('lists configured providers from the full registry', async () => {
    expect(services.ops.quota.providerIds).toHaveLength(17);
    expect((await call('GET', '/api/quota/providers')).data).toEqual({ providers: ['openrouter'] });
  });

  it('never returns stored or upstream credentials', async () => {
    expect((await call('GET', '/api/quota/openrouter')).text).not.toContain('sk-super-secret');

    const saved = await call('PUT', '/api/quota/credentials/ollama-cloud', { cookie: 'session=very-private' });
    expect(saved.status).toBe(200);
    expect(saved.data).toEqual({ configured: true, secretMasked: '••••••••' });
    const read = await call('GET', '/api/quota/credentials/ollama-cloud');
    expect(read.text).not.toContain('very-private');
    expect(fs.statSync(path.join(dataDir, 'quota', 'ollama-cloud.json')).mode & 0o777).toBe(0o600);

    expect((await call('DELETE', '/api/quota/credentials/ollama-cloud')).data).toEqual({ configured: false });
    expect((await call('GET', '/api/quota/credentials/unknown')).status).toBe(404);
    expect((await call('POST', '/api/quota/credentials/ollama-cloud/import')).data.code).toBe('IMPORT_UNAVAILABLE');
  });
});

describe('usage analytics', () => {
  it('rolls up settled turns once across overlapping syncs and includes all provider models on drill-down', async () => {
    const db = await openSqliteDb(opencodeDb, { wal: false });
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT)');
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
    db.prepare('INSERT INTO session VALUES (?, ?)').run('s1', project);
    const insert = (id: string, created: number, completed = true, modelID = 'claude-sonnet-4-5-20250929') =>
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        id,
        's1',
        created,
        JSON.stringify({
          role: 'assistant',
          providerID: 'anthropic',
          modelID,
          cost: 0.5,
          tokens: { input: 10, output: 5 },
          time: { created, ...(completed ? { completed: created + 1 } : {}) },
        }),
      );
    insert('prior', Date.now() - 30 * 3600_000);
    insert('m1', Date.now() - 600_000);
    insert('streaming', Date.now() - 1000, false);

    const read = () => call('GET', '/api/usage/analytics?range=7d&refresh=1&groupBy=model');
    const first = await read();
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.data.summary).toMatchObject({ turns: 2, totalTokens: 30, costUsd: 1, sessions: 1 });
    expect(first.data.models[0]).toMatchObject({ id: 'claude-sonnet-4.5', providerId: 'claude' });

    insert('m2', Date.now() - 300_000);
    const hourly = (await call('GET', '/api/usage/analytics?range=24h&refresh=1')).data.previousPeriod.hourly;
    expect(hourly).toHaveLength(24);
    expect(hourly.filter((hour: { turns: number }) => hour.turns)).toEqual([{ turns: 1, sessions: 1, totalTokens: 15, costUsd: 0.5 }]);
    expect((await read()).data.summary.turns).toBe(3);
    expect((await read()).data.summary.turns).toBe(3);
    for (let i = 0; i < 26; i++) insert(`other-${i}`, Date.now() - 60_000 + i, true, `example-model-${i}`);
    db.close();
    expect((await read()).data.models).toHaveLength(25);
    expect((await call('GET', '/api/usage/analytics?range=7d&refresh=1&provider=claude')).data.models).toHaveLength(27);
  });
});

describe('magic prompts', () => {
  it('creates, validates and resets overrides', async () => {
    expect((await call('PUT', '/api/magic-prompts/git.commit', { text: 'custom' })).data.overrides).toEqual({ 'git.commit': 'custom' });
    expect((await call('GET', '/api/magic-prompts')).data.overrides).toEqual({ 'git.commit': 'custom' });
    expect((await call('PUT', '/api/magic-prompts/a.visible', { text: '  ' })).status).toBe(400);
    expect((await call('PUT', '/api/magic-prompts/BAD', { text: 'x' })).status).toBe(400);
    expect((await call('DELETE', '/api/magic-prompts/git.commit')).data.overrides).toEqual({});
  });

  it('does not overwrite a corrupt file', async () => {
    const file = path.join(dataDir, 'magic-prompts.json');
    fs.writeFileSync(file, '{broken');
    expect((await call('PUT', '/api/magic-prompts/git.commit', { text: 'x' })).status).toBe(500);
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
    fs.rmSync(file);
  });
});

describe('config sync', () => {
  const base = '/api/yuri/config-sync';

  it('probes, backs up on prepare, and finalizes one run at a time', async () => {
    const configDir = path.join(home, '.config', 'opencode');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'AGENTS.md'), 'original');
    const plan = { files: [{ path: 'AGENTS.md' }] };

    const probe = await call('POST', `${base}/probe`, { plan });
    expect(probe.status).toBe(200);
    expect(probe.data.remoteExisting).toEqual(['AGENTS.md']);

    expect((await call('POST', `${base}/prepare`, { plan, syncRunId: 'run-1' })).data).toEqual({ ok: true, syncRunId: 'run-1', ready: true });
    expect((await call('POST', `${base}/prepare`, { plan, syncRunId: 'run-2' })).status).toBe(409);
    expect(fs.readFileSync(path.join(configDir, '.yuri.sync-backup', 'run-1', 'AGENTS.md'), 'utf8')).toBe('original');
    expect((await call('POST', `${base}/finalize`, { syncRunId: 'run-2' })).status).toBe(409);
    expect((await call('POST', `${base}/finalize`, { syncRunId: 'run-1' })).data.ok).toBe(true);
  });

  it('rejects plan paths outside the allowlist', async () => {
    const response = await call('POST', `${base}/prepare`, { plan: { deletes: ['../../data'] }, syncRunId: 'run-3' });
    expect(response.status).toBe(400);
    expect(fs.existsSync(dataDir)).toBe(true);
  });
});

describe('config sync hardening', () => {
  const base = '/api/yuri/config-sync';
  const configDir = path.join(home, '.config', 'opencode');
  const plugins = ['opencode-foo@1.2.3', '@scope/bar', 'file:///x/p.js', './local.ts', '../up.ts', '/abs/p.js', 'pkg@file:../x'];
  const source = JSON.stringify({ plugin: plugins, plugins: [{ package: './obj' }, { package: 'obj-pkg' }] });
  const kept = { plugin: ['opencode-foo@1.2.3', '@scope/bar'], plugins: [{ package: 'obj-pkg' }] };

  const unpack = (payload: Uint8Array) => {
    const directory = fs.mkdtempSync(path.join(root, 'unpack-'));
    execFileSync('tar', ['-xzf', '-', '-C', directory], { input: payload });
    return directory;
  };
  const archive = (files: Record<string, string>) => {
    const directory = fs.mkdtempSync(path.join(root, 'archive-'));
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      fs.writeFileSync(path.join(directory, name), content);
    }
    return execFileSync('tar', ['-czf', '-', '-C', directory, ...fs.readdirSync(directory)]);
  };

  it('neither follows links nor ships local plugins when packing', async () => {
    fs.mkdirSync(path.join(configDir, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'opencode.json'), source);
    fs.writeFileSync(path.join(configDir, 'skills', 'real.md'), 'real');
    fs.writeFileSync(path.join(outside, 'exfil.txt'), 'exfil');
    fs.symlinkSync(path.join(outside, 'exfil.txt'), path.join(configDir, 'skills', 'link.md'));
    fs.symlinkSync(outside, path.join(configDir, 'commands'));
    try {
      const packed = unpack(await services.ops.configSync.download('config'));
      expect(fs.readdirSync(path.join(packed, 'skills'))).toEqual(['real.md']);
      expect(fs.existsSync(path.join(packed, 'commands'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(packed, 'opencode.json'), 'utf8'))).toEqual(kept);
      expect(fs.readFileSync(path.join(configDir, 'opencode.json'), 'utf8')).toBe(source);
    } finally {
      fs.rmSync(path.join(configDir, 'skills'), { recursive: true });
      fs.rmSync(path.join(configDir, 'commands'));
    }
  });

  it('refuses to extract through a pre-existing link and strips received local plugins', async () => {
    fs.mkdirSync(path.join(configDir, 'skills'), { recursive: true });
    fs.symlinkSync(outside, path.join(configDir, 'skills', 'linked'));
    await services.ops.configSync.prepare({}, 'harden-1');
    const put = (payload: Buffer) =>
      services.ops.configSync.put('harden-1', 'config', new Request(`http://gateway.test${base}`, { method: 'PUT', body: new Uint8Array(payload) }));
    try {
      await expect(put(archive({ 'skills/linked/pwned.md': 'x' }))).rejects.toMatchObject({ code: 'sync_invalid_symlink' });
      expect(fs.existsSync(path.join(outside, 'pwned.md'))).toBe(false);

      await put(archive({ 'opencode.json': source }));
      expect(JSON.parse(fs.readFileSync(path.join(configDir, 'opencode.json'), 'utf8'))).toEqual(kept);
    } finally {
      services.ops.configSync.abort('harden-1');
      fs.rmSync(path.join(configDir, 'skills'), { recursive: true });
    }
  });

  it('packs only requested allowlisted entries when entries query is supplied', async () => {
    fs.mkdirSync(path.join(configDir, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'AGENTS.md'), 'rules');
    fs.writeFileSync(path.join(configDir, 'opencode.json'), source);
    fs.writeFileSync(path.join(configDir, 'skills', 's1.md'), 'skill-1');
    try {
      const subsetRes = await Effect.runPromise(
        router.handle(new Request(`http://gateway.test${base}/download/config?entries=AGENTS.md,skills`)),
      );
      expect(subsetRes.status).toBe(200);
      const unpacked = unpack(new Uint8Array(await subsetRes.arrayBuffer()));
      expect(fs.readFileSync(path.join(unpacked, 'AGENTS.md'), 'utf8')).toBe('rules');
      expect(fs.readFileSync(path.join(unpacked, 'skills', 's1.md'), 'utf8')).toBe('skill-1');
      expect(fs.existsSync(path.join(unpacked, 'opencode.json'))).toBe(false);

      const invalidRes = await Effect.runPromise(
        router.handle(new Request(`http://gateway.test${base}/download/config?entries=../secret`)),
      );
      expect(invalidRes.status).toBe(400);
    } finally {
      fs.rmSync(path.join(configDir, 'skills'), { recursive: true, force: true });
    }
  });

  it('transfers provider credentials and magpie config using default host transfers while preserving existing accounts', async () => {
    const authDir = path.join(home, '.local', 'share', 'opencode');
    const magpieDir = path.join(home, '.config', 'magpie');
    fs.mkdirSync(authDir, { recursive: true });
    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, 'auth.json'),
      JSON.stringify({ openai: { type: 'api', key: 'sk-src-openai' }, existingOnly: { type: 'api', key: 'sk-keep' } }),
    );
    fs.writeFileSync(path.join(magpieDir, 'settings.json'), JSON.stringify({ port: 3425 }));
    try {
      const probed = await call('POST', `${base}/probe`, { plan: { providerCredentials: true, magpie: true } });
      expect(probed.status).toBe(200);
      expect(probed.data.inventory.providerCredentials).toEqual({ count: 2, providers: ['existingOnly', 'openai'] });
      expect(probed.data.inventory.magpie).toMatchObject({ configured: true, fileCount: 1 });
      // Plaintext secrets must never appear in probe responses.
      expect(JSON.stringify(probed.data)).not.toContain('sk-src-openai');

      const credPayload = await services.ops.configSync.download('credentials');
      const magpiePayload = await services.ops.configSync.download('magpie');

      // Mutate destination auth.json to simulate a peer with another account.
      fs.writeFileSync(
        path.join(authDir, 'auth.json'),
        JSON.stringify({ anthropic: { type: 'api', key: 'sk-peer-anthropic' } }),
      );
      fs.writeFileSync(path.join(magpieDir, 'settings.json'), JSON.stringify({ port: 9999 }));

      const plan = { providerCredentials: true, magpie: true };
      await services.ops.configSync.prepare(plan, 'transfer-1');
      await services.ops.configSync.put(
        'transfer-1',
        'credentials',
        new Request(`http://gateway.test${base}`, { method: 'PUT', body: new Uint8Array(credPayload) }),
      );
      await services.ops.configSync.put(
        'transfer-1',
        'magpie',
        new Request(`http://gateway.test${base}`, { method: 'PUT', body: new Uint8Array(magpiePayload) }),
      );
      const finalized = await services.ops.configSync.finalize('transfer-1');
      expect(finalized.ok).toBe(true);

      const mergedAuth = JSON.parse(fs.readFileSync(path.join(authDir, 'auth.json'), 'utf8'));
      expect(mergedAuth.openai.key).toBe('sk-src-openai');
      expect(mergedAuth.anthropic.key).toBe('sk-peer-anthropic');
      expect(JSON.parse(fs.readFileSync(path.join(magpieDir, 'settings.json'), 'utf8'))).toEqual({ port: 3425 });
    } finally {
      fs.rmSync(authDir, { recursive: true, force: true });
      fs.rmSync(magpieDir, { recursive: true, force: true });
    }
  });
});

describe('ops authorization', () => {
  it('exposes host update to the embedding process without HTTP', async () => {
    expect((await services.ops.hostUpdate.get('stable') as { supported: boolean }).supported).toBe(false);
    await expect(services.ops.hostUpdate.start({ version: '1.0.0', channel: 'stable', planId: 'p' }))
      .rejects.toMatchObject({ code: 'host_update_unsupported' });
    expect(services.ops.hostUpdate.isBusy()).toBe(false);
    services.ops.hostUpdate.progress(50);
  });

  it('refuses self-update and desktop probing without authentication', async () => {
    expect((await call('GET', '/api/system/update')).status).toBe(401);
    expect((await call('GET', '/api/yuri/onboarding/desktop-tools')).status).toBe(401);
    const authorized = await call('GET', '/api/system/update', undefined, { 'x-test-client': 'client-1' });
    expect(authorized.data.supported).toBe(false);
    expect(authorized.data.currentVersion).toBe('9.9.9-test');
  });
});
