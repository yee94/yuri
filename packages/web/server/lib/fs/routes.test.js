import { EventEmitter } from 'events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerFsRoutes } from './routes.js';

const createRouteRegistry = () => {
  const routes = new Map();
  return {
    app: {
      get(routePath, handler) {
        routes.set(`GET ${routePath}`, handler);
      },
      post(routePath, handler) {
        routes.set(`POST ${routePath}`, handler);
      },
      put(routePath, handler) {
        routes.set(`PUT ${routePath}`, handler);
      },
    },
    getRoute(method, routePath) {
      return routes.get(`${method} ${routePath}`);
    },
  };
};

const createMockResponse = () => {
  let statusCode = 200;
  let body = null;
  const headers = new Map();
  return {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
    type() {
      return this;
    },
    send(payload) {
      body = payload;
      return this;
    },
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  };
};

// Fake child process: emits the configured stdout then closes with the given code.
const createSpawn = ({ stdoutByCommand = {}, exitCode = 0 } = {}) => {
  const calls = [];
  const spawn = vi.fn((_shell, args) => {
    const command = args[args.length - 1];
    calls.push(command);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const out = stdoutByCommand[command];
      if (out) child.stdout.emit('data', Buffer.from(out));
      child.emit('close', exitCode, null);
    });
    return child;
  });
  return { spawn, calls };
};

const createDeferredSpawn = ({ stdoutByCommand = {}, exitCode = 0 } = {}) => {
  const calls = [];
  const pending = [];
  const spawn = vi.fn((_shell, args) => {
    const command = args[args.length - 1];
    calls.push(command);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    pending.push({ child, command });
    return child;
  });
  const closeNext = () => {
    const entry = pending.shift();
    if (!entry) return;
    const out = stdoutByCommand[entry.command];
    if (out) entry.child.stdout.emit('data', Buffer.from(out));
    entry.child.emit('close', exitCode, null);
  };
  return { spawn, calls, closeNext };
};

const registerExec = ({ spawn }) => {
  const { app, getRoute } = createRouteRegistry();
  registerFsRoutes(app, {
    os: { homedir: () => '/home/user' },
    path,
    fsPromises: {
      realpath: async (targetPath) => targetPath,
      stat: async () => ({ isDirectory: () => true }),
    },
    spawn,
    crypto: { randomUUID: (() => { let n = 0; return () => `job-${n++}`; })() },
    normalizeDirectoryPath: (p) => p,
    resolveProjectDirectory: async () => ({ directory: '/repo' }),
    buildAugmentedPath: () => '/usr/bin',
    resolveGitBinaryForSpawn: () => 'git',
    yuriUserConfigRoot: '/home/user/.config',
  });
  return getRoute('POST', '/api/fs/exec');
};

const registerWrite = (fsPromises) => {
  const { app, getRoute } = createRouteRegistry();
  registerFsRoutes(app, {
    os: { homedir: () => '/home/user' },
    path: path.posix,
    fsPromises: {
      realpath: async (targetPath) => targetPath,
      ...fsPromises,
    },
    spawn: vi.fn(),
    crypto: { randomUUID: () => 'job-0' },
    normalizeDirectoryPath: (p) => p,
    resolveProjectDirectory: async () => ({ directory: '/repo' }),
    buildAugmentedPath: () => '/usr/bin',
    resolveGitBinaryForSpawn: () => 'git',
    yuriUserConfigRoot: '/home/user/.config',
  });
  return getRoute('POST', '/api/fs/write');
};

const registerRead = (fsPromises) => {
  const { app, getRoute } = createRouteRegistry();
  registerFsRoutes(app, {
    os: { homedir: () => '/home/user' },
    path: path.posix,
    fsPromises: {
      realpath: async (targetPath) => targetPath,
      ...fsPromises,
    },
    spawn: vi.fn(),
    crypto: { randomUUID: () => 'job-0' },
    normalizeDirectoryPath: (p) => p,
    resolveProjectDirectory: async () => ({ directory: '/repo' }),
    buildAugmentedPath: () => '/usr/bin',
    resolveGitBinaryForSpawn: () => 'git',
    yuriUserConfigRoot: '/home/user/.config',
  });
  return getRoute('GET', '/api/fs/read');
};

const registerStat = (fsPromises) => {
  const { app, getRoute } = createRouteRegistry();
  registerFsRoutes(app, {
    os: { homedir: () => '/home/user' },
    path: path.posix,
    fsPromises: {
      realpath: async (targetPath) => targetPath,
      ...fsPromises,
    },
    spawn: vi.fn(),
    crypto: { randomUUID: () => 'job-0' },
    normalizeDirectoryPath: (p) => p,
    resolveProjectDirectory: async () => ({ directory: '/repo' }),
    buildAugmentedPath: () => '/usr/bin',
    resolveGitBinaryForSpawn: () => 'git',
    yuriUserConfigRoot: '/home/user/.config',
  });
  return getRoute('GET', '/api/fs/stat');
};

const registerRaw = (fsPromises) => {
  const { app, getRoute } = createRouteRegistry();
  registerFsRoutes(app, {
    os: { homedir: () => '/home/user' },
    path: path.posix,
    fsPromises: {
      realpath: async (targetPath) => targetPath,
      ...fsPromises,
    },
    spawn: vi.fn(),
    crypto: { randomUUID: () => 'job-0' },
    normalizeDirectoryPath: (p) => p,
    resolveProjectDirectory: async () => ({ directory: '/repo' }),
    buildAugmentedPath: () => '/usr/bin',
    resolveGitBinaryForSpawn: () => 'git',
    yuriUserConfigRoot: '/home/user/.config',
  });
  return getRoute('GET', '/api/fs/raw');
};

const registerPromptAttachment = (fsPromises, extras = {}) => {
  const { app, getRoute } = createRouteRegistry();
  registerFsRoutes(app, {
    os: { homedir: () => '/home/user' },
    path: path.posix,
    fsPromises: {
      realpath: async (targetPath) => targetPath,
      ...fsPromises,
    },
    spawn: vi.fn(),
    crypto: { randomUUID: () => 'job-0' },
    normalizeDirectoryPath: (p) => p,
    resolveProjectDirectory: async () => ({ directory: '/repo' }),
    buildAugmentedPath: () => '/usr/bin',
    resolveGitBinaryForSpawn: () => 'git',
    yuriUserConfigRoot: '/home/user/.config',
    yuriDataDir: '/data/yuri',
    ...extras,
  });
  return getRoute('PUT', '/api/fs/prompt-attachments/:attachmentID');
};

const registerMkdir = (fsPromises) => {
  const { app, getRoute } = createRouteRegistry();
  registerFsRoutes(app, {
    os: { homedir: () => '/home/user' },
    path: path.posix,
    fsPromises: {
      realpath: async (targetPath) => targetPath,
      ...fsPromises,
    },
    spawn: vi.fn(),
    crypto: { randomUUID: () => 'job-0' },
    normalizeDirectoryPath: (p) => p,
    resolveProjectDirectory: async () => ({ directory: '/repo' }),
    buildAugmentedPath: () => '/usr/bin',
    resolveGitBinaryForSpawn: () => 'git',
    yuriUserConfigRoot: '/home/user/.config',
  });
  return getRoute('POST', '/api/fs/mkdir');
};

const callExec = async (handler, body) => {
  const res = createMockResponse();
  await handler({ body }, res);
  return res;
};

const callWrite = async (handler, body) => {
  const res = createMockResponse();
  await handler({ body }, res);
  return res;
};

const callRead = async (handler, query) => {
  const res = createMockResponse();
  await handler({ query }, res);
  return res;
};

const callStat = async (handler, query) => {
  const res = createMockResponse();
  await handler({ query }, res);
  return res;
};

const callRaw = async (handler, query) => {
  const res = createMockResponse();
  await handler({ query }, res);
  return res;
};

const callMkdir = async (handler, body) => {
  const res = createMockResponse();
  await handler({ body }, res);
  return res;
};

describe('fs recent repositories', () => {
  let root;
  let home;
  let discover;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yuri-recent-repositories-'));
    home = path.join(root, 'home');
    await fs.promises.mkdir(home);
    const { app, getRoute } = createRouteRegistry();
    registerFsRoutes(app, {
      os: { homedir: () => home, platform: () => 'darwin' }, path, fsPromises: fs.promises,
      listProjectPaths: () => [path.join(root, 'volume', 'projects', 'registered')],
    });
    discover = async () => {
      const events = new EventEmitter();
      const response = Object.assign(createMockResponse(), {
        once: events.once.bind(events),
        set(name, value) { this.setHeader(name, value); return this; },
      });
      await getRoute('GET', '/api/fs/recent-repositories')({}, response);
      return response;
    };
  });

  afterEach(async () => {
    await fs.promises.rm(root, { force: true, recursive: true });
  });

  async function writeRepo(directory, branch, headTime) {
    const git = path.join(directory, '.git');
    await fs.promises.mkdir(git, { recursive: true });
    const head = path.join(git, 'HEAD');
    await fs.promises.writeFile(head, `ref: refs/heads/${branch}\n`);
    await fs.promises.utimes(head, headTime, headTime);
    return git;
  }

  it('reads metadata without a Git command, includes an unborn branch, and ranks by activity', async () => {
    const ordinary = path.join(home, 'Code', 'group', 'ordinary');
    const fresh = path.join(home, 'Code', 'fresh');
    const sibling = path.join(root, 'volume', 'projects', 'sibling');
    const git = await writeRepo(ordinary, 'feature/editor', 1000);
    await fs.promises.mkdir(path.join(git, 'logs'));
    await fs.promises.writeFile(path.join(git, 'logs', 'HEAD'), 'reflog');
    await fs.promises.utimes(path.join(git, 'logs', 'HEAD'), 3000, 3000);
    await writeRepo(fresh, 'main', 2000);
    await writeRepo(sibling, 'dev', 1500);
    await writeRepo(path.join(home, 'Documents', 'protected'), 'main', 4000);
    await writeRepo(path.join(home, 'Code', 'node_modules', 'ignored'), 'main', 4000);
    await writeRepo(path.join(home, 'Code', 'group', 'deep', 'too-deep'), 'main', 4000);
    const response = await discover();
    expect(response.statusCode).toBe(200);
    expect(response.getHeader('cache-control')).toBe('no-store');
    expect(response.body).toEqual({ repositories: [
      { path: ordinary, branch: 'feature/editor' }, { path: fresh, branch: 'main' }, { path: sibling, branch: 'dev' },
    ] });
  });

  it('distinguishes an ordinary folder from a failed home scan', async () => {
    await fs.promises.mkdir(path.join(home, 'notes'));
    expect((await discover()).body).toEqual({ repositories: [] });
    await fs.promises.rmdir(path.join(home, 'notes'));
    await fs.promises.rmdir(home);
    expect((await discover()).statusCode).toBe(500);
  });
});

describe('fs stat', () => {
  it.each([
    ['two-byte code point split after byte 1', Buffer.from('a'.repeat(8191) + 'é'), false],
    ['Chinese split after byte 2', Buffer.from('a'.repeat(8190) + '好'), false],
    ['emoji split after byte 1', Buffer.from('a'.repeat(8191) + '😀'), false],
    ['emoji split after byte 2', Buffer.from('a'.repeat(8190) + '😀'), false],
    ['emoji split after byte 3', Buffer.from('a'.repeat(8189) + '😀'), false],
    ['complete Chinese at exact sample EOF', Buffer.from('a'.repeat(8189) + '好'), false],
    ['empty file', Buffer.alloc(0), false],
    ['incomplete UTF-8 at short EOF', Buffer.from([0xe5, 0xa5]), true],
    ['incomplete UTF-8 at exact sample EOF', Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from([0xe5])]), true],
    ['invalid leading byte before non-EOF boundary', Buffer.concat([Buffer.from([0xff]), Buffer.alloc(8192, 0x61)]), true],
    ['NUL before non-EOF boundary', Buffer.concat([Buffer.from([0]), Buffer.alloc(8192, 0x61)]), true],
    ['invalid continuation at non-EOF boundary', Buffer.concat([Buffer.alloc(8190, 0x61), Buffer.from([0xe5, 0x61, 0x61])]), true],
    ['overlong sequence at non-EOF boundary', Buffer.concat([Buffer.alloc(8190, 0x61), Buffer.from([0xe0, 0x80, 0x80])]), true],
    ['surrogate at non-EOF boundary', Buffer.concat([Buffer.alloc(8190, 0x61), Buffer.from([0xed, 0xa0, 0x80])]), true],
    ['out-of-range code point at non-EOF boundary', Buffer.concat([Buffer.alloc(8190, 0x61), Buffer.from([0xf4, 0x90, 0x80, 0x80])]), true],
  ])('classifies %s', async (_name, bytes, expected) => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yuri-binary-sample-'));
    const filePath = path.join(directory, 'report.eficy');
    try {
      await fs.promises.writeFile(filePath, bytes);
      const res = await callStat(registerStat(fs.promises), { path: filePath });
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ isBinary: expected });
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps Chinese UTF-8 crossing the 8192-byte sample boundary previewable', async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yuri-binary-sample-'));
    const filePath = path.join(directory, 'report.shadcn.eficy');
    try {
      await fs.promises.writeFile(filePath, 'a'.repeat(8191) + '好' + 'b'.repeat(28573));
      const res = await callStat(registerStat(fs.promises), { path: filePath });
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ size: 36767, isBinary: false });
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });

  it('reports binary content from a bounded byte sample', async () => {
    const file = {
      read: vi.fn(async (buffer) => {
        buffer.set([0x00, 0x61]);
        return { bytesRead: 2 };
      }),
      close: vi.fn(async () => undefined),
    };
    const handler = registerStat({
      stat: vi.fn(async () => ({ isFile: () => true, size: 2, mtimeMs: 1 })),
      open: vi.fn(async () => file),
    });

    const res = await callStat(handler, { path: '/repo/artifact.dmg' });

    expect(res.body).toEqual({ path: '/repo/artifact.dmg', isFile: true, size: 2, mtimeMs: 1, isBinary: true, mimeType: 'application/octet-stream', filename: 'artifact.dmg' });
    expect(file.read).toHaveBeenCalledWith(expect.any(Buffer), 0, 8192, 0);
    expect(file.close).toHaveBeenCalledOnce();
  });

  it('keeps UTF-8 text previewable', async () => {
    const file = {
      stat: vi.fn(async () => ({ size: 23 })),
      read: vi.fn(async (buffer) => {
        buffer.set(Buffer.from('export const value = 1;'));
        return { bytesRead: 23 };
      }),
      close: vi.fn(async () => undefined),
    };
    const handler = registerStat({
      stat: vi.fn(async () => ({ isFile: () => true, size: 23, mtimeMs: 1 })),
      open: vi.fn(async () => file),
    });

    const res = await callStat(handler, { path: '/repo/source.unknown' });

    expect(res.body).toMatchObject({ isBinary: false });
  });
});

describe('fs prompt attachments', () => {
  it('streams a large relay upload to a host tmp path with the original filename', async () => {
    const handler = registerPromptAttachment({});
    const chunk = Buffer.alloc(1024 * 1024, 7);
    const hash = createHash('sha256');
    for (let i = 0; i < 26; i++) hash.update(chunk);
    const digest = hash.digest('hex');
    const res = createMockResponse();
    await handler({
      params: { attachmentID: 'att-large' },
      query: { storage: 'temporary' },
      headers: {
        'x-yuri-content-length': String(chunk.length * 26),
        'x-yuri-sha256': digest,
        'x-yuri-mime': 'application/gzip',
        'x-yuri-filename': encodeURIComponent('../../trace.json.gz'),
      },
      async *[Symbol.asyncIterator]() { for (let i = 0; i < 26; i++) yield chunk; },
    }, res);
    expect(res.body).toMatchObject({ success: true, size: chunk.length * 26, sha256: digest });
    const dir = path.dirname(res.body.path);
    try {
      expect(path.dirname(dir)).toBe(os.tmpdir());
      expect(path.basename(dir)).toMatch(/^yuri-prompt-/);
      expect(path.basename(res.body.path)).toBe('trace.json.gz');
      expect(fs.statSync(res.body.path).size).toBe(chunk.length * 26);
      expect(createHash('sha256').update(fs.readFileSync(res.body.path)).digest('hex')).toBe(digest);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('stores binary bytes under the data-dir content-addressed path', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-prompt-att-'));
    const handler = registerPromptAttachment({}, { yuriDataDir: dataDir });
    const body = Buffer.from('hello-image');
    const digest = createHash('sha256').update(body).digest('hex');
    const req = {
      params: { attachmentID: 'att-1' },
      headers: {
        'content-length': String(body.length),
        'x-yuri-sha256': digest,
        'x-yuri-mime': 'image/png',
        'x-yuri-filename': 'photo.png',
      },
      async *[Symbol.asyncIterator]() {
        yield body;
      },
    };
    const res = createMockResponse();
    await handler(req, res);

    expect(res.body).toMatchObject({
      success: true,
      size: body.length,
      mime: 'image/png',
      sha256: digest,
    });
    expect(fs.existsSync(res.body.path)).toBe(true);
    expect(path.basename(res.body.path)).toBe(`${digest}.png`);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('rejects digest mismatches without writing a durable file', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-prompt-att-bad-'));
    const handler = registerPromptAttachment({}, { yuriDataDir: dataDir });
    const body = Buffer.from('hello-image');
    const req = {
      params: { attachmentID: 'att-1' },
      headers: {
        'content-length': String(body.length),
        'x-yuri-sha256': 'a'.repeat(64),
        'x-yuri-mime': 'image/png',
      },
      async *[Symbol.asyncIterator]() {
        yield body;
      },
    };
    const res = createMockResponse();
    await handler(req, res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Attachment digest mismatch' });
    const storeRoot = path.join(dataDir, 'prompt-attachments');
    expect(fs.existsSync(storeRoot) ? fs.readdirSync(storeRoot).length : 0).toBe(0);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('reports unavailable storage when the data dir is missing', async () => {
    const handler = registerPromptAttachment({}, { yuriDataDir: '' });
    const res = createMockResponse();
    await handler({
      params: { attachmentID: 'att-1' },
      headers: {
        'content-length': '1',
        'x-yuri-sha256': 'a'.repeat(64),
        'x-yuri-mime': 'image/png',
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('x');
      },
    }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'Prompt attachment storage is unavailable' });
  });
});

describe('fs write', () => {
  it('does not rewrite a file when content is unchanged', async () => {
    const fsPromises = {
      readFile: vi.fn(async () => 'same'),
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
    };
    const handler = registerWrite(fsPromises);

    const res = await callWrite(handler, { path: '/repo/file.txt', content: 'same' });

    expect(res.body).toEqual({ success: true, path: '/repo/file.txt' });
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
  });

  it('writes a file when content changed', async () => {
    const fsPromises = {
      readFile: vi.fn(async () => 'old'),
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      unlink: vi.fn(async () => undefined),
    };
    const handler = registerWrite(fsPromises);

    const res = await callWrite(handler, { path: '/repo/file.txt', content: 'new' });

    expect(res.body).toEqual({ success: true, path: '/repo/file.txt' });
    expect(fsPromises.mkdir).toHaveBeenCalledWith('/repo', { recursive: true });
    const tmp = fsPromises.writeFile.mock.calls[0][0];
    expect(tmp).toMatch(/^\/repo\/file\.txt\.tmp-/);
    expect(fsPromises.writeFile).toHaveBeenCalledWith(tmp, 'new', 'utf8');
    expect(fsPromises.rename).toHaveBeenCalledWith(tmp, '/repo/file.txt');
    expect(fsPromises.unlink).not.toHaveBeenCalled();
  });

  it('writes through existing symlinks without replacing the link', async () => {
    const fsPromises = {
      realpath: vi.fn(async (targetPath) => {
        if (targetPath === '/repo/link.txt') return '/repo/target.txt';
        return targetPath;
      }),
      readFile: vi.fn(async () => 'old'),
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      unlink: vi.fn(async () => undefined),
    };
    const handler = registerWrite(fsPromises);

    const res = await callWrite(handler, { path: '/repo/link.txt', content: 'new' });

    expect(res.body).toEqual({ success: true, path: '/repo/link.txt' });
    expect(fsPromises.readFile).toHaveBeenCalledWith('/repo/target.txt', 'utf8');
    const tmp = fsPromises.writeFile.mock.calls[0][0];
    expect(tmp).toMatch(/^\/repo\/target\.txt\.tmp-/);
    expect(fsPromises.rename).toHaveBeenCalledWith(tmp, '/repo/target.txt');
    expect(fsPromises.rename).not.toHaveBeenCalledWith(expect.any(String), '/repo/link.txt');
  });

  it('rejects existing symlinks that resolve outside the workspace', async () => {
    const fsPromises = {
      realpath: vi.fn(async (targetPath) => {
        if (targetPath === '/repo/link.txt') return '/outside/target.txt';
        return targetPath;
      }),
      readFile: vi.fn(async () => 'old'),
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      unlink: vi.fn(async () => undefined),
    };
    const handler = registerWrite(fsPromises);

    const res = await callWrite(handler, { path: '/repo/link.txt', content: 'new' });

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(fsPromises.writeFile).not.toHaveBeenCalled();
    expect(fsPromises.rename).not.toHaveBeenCalled();
  });
});

describe('fs read', () => {
  it('reads files outside the active workspace', async () => {
    const fsPromises = {
      stat: vi.fn(async () => ({ isFile: () => true, size: 3 })),
      readFile: vi.fn(async () => 'secret'),
    };
    const handler = registerRead(fsPromises);

    const res = await callRead(handler, { path: '/etc/passwd' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('secret');
  });

  it('reads a requested path regardless of a legacy outside-file grant', async () => {
    const fsPromises = {
      realpath: vi.fn(async (targetPath) => targetPath),
      stat: vi.fn(async () => ({ isFile: () => true, size: 6 })),
      readFile: vi.fn(async () => 'secret'),
    };
    const handler = registerRead(fsPromises);

    const res = await callRead(handler, {
      path: '/outside/b.txt',
      allowOutsideWorkspace: 'true',
      outsideFileGrant: 'legacy-grant',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('secret');
  });

  it('reads raw files outside the active workspace', async () => {
    const fsPromises = {
      realpath: vi.fn(async (targetPath) => targetPath),
      stat: vi.fn(async () => ({ isFile: () => true, size: 6 })),
      readFile: vi.fn(async () => Buffer.from('secret')),
    };
    const handler = registerRaw(fsPromises);

    const res = await callRaw(handler, {
      path: '/outside/image.png',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(Buffer.from('secret'));
  });

  it('rejects outside workspace mkdir without a trusted directory grant', async () => {
    const fsPromises = {
      mkdir: vi.fn(async () => undefined),
    };
    const handler = registerMkdir(fsPromises);

    const res = await callMkdir(handler, { path: '/tmp/staging', allowOutsideWorkspace: true });

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Outside workspace directory creation requires a grant' });
    expect(fsPromises.mkdir).not.toHaveBeenCalled();
  });

  it('logs when empty-read retries are exhausted after non-empty stat', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fsPromises = {
      stat: vi.fn(async () => ({ isFile: () => true, size: 3 })),
      readFile: vi.fn(async () => ''),
    };
    const handler = registerRead(fsPromises);

    const res = await callRead(handler, { path: '/repo/file.txt' });

    expect(res.body).toBe('');
    expect(fsPromises.readFile).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Read retry exhausted for /repo/file.txt'));
    warn.mockRestore();
  });

  it('signals optional missing files while preserving an empty plain-text body', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const handler = registerRead({
      realpath: vi.fn(async (targetPath) => {
        if (targetPath === '/repo/missing.txt') throw missing;
        return targetPath;
      }),
    });

    const res = await callRead(handler, { path: '/repo/missing.txt', optional: 'true' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(res.getHeader('x-yuri-file-exists')).toBe('false');
  });

  it('signals optional empty files as existing', async () => {
    const handler = registerRead({
      stat: vi.fn(async () => ({ isFile: () => true, size: 0 })),
      readFile: vi.fn(async () => ''),
    });

    const res = await callRead(handler, { path: '/repo/empty.txt', optional: 'true' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(res.getHeader('x-yuri-file-exists')).toBe('true');
  });

  it('keeps regular missing-file reads at 404', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const handler = registerRead({ realpath: vi.fn(async () => { throw missing; }) });

    const res = await callRead(handler, { path: '/repo/missing.txt' });

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'File not found' });
  });
});

describe('fs exec git-read cache', () => {
  beforeEach(() => {
    delete process.env.YURI_GIT_READ_CACHE_TTL_MS;
  });

  afterEach(() => {
    delete process.env.YURI_GIT_READ_CACHE_TTL_MS;
  });

  it('rejects background command execution', async () => {
    const { spawn } = createSpawn();
    const handler = registerExec({ spawn });

    const res = await callExec(handler, { commands: ['id'], cwd: '/repo', background: true });

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Background command execution is not allowed' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('rejects command execution outside the workspace', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { spawn } = createSpawn();
    const handler = registerExec({ spawn });

    const res = await callExec(handler, { commands: ['id'], cwd: '/' });

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Path is outside of active workspace' });
    expect(spawn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('caches an allowlisted git rev-parse across identical requests', async () => {
    const command = 'git rev-parse --absolute-git-dir --git-common-dir';
    const { spawn, calls } = createSpawn({ stdoutByCommand: { [command]: '/repo/.git\n.git\n' } });
    const handler = registerExec({ spawn });

    const first = await callExec(handler, { commands: [command], cwd: '/repo' });
    const second = await callExec(handler, { commands: [command], cwd: '/repo' });

    expect(first.body.results[0].stdout).toBe('/repo/.git\n.git');
    expect(second.body.results[0].stdout).toBe('/repo/.git\n.git');
    expect(second.body.success).toBe(true);
    // Spawned once; the second request is served from cache.
    expect(calls.length).toBe(1);
  });

  it('dedupes concurrent identical git-read requests while the first is in flight', async () => {
    const command = 'git rev-parse --absolute-git-dir --git-common-dir';
    const { spawn, calls, closeNext } = createDeferredSpawn({ stdoutByCommand: { [command]: '/repo/.git\n.git\n' } });
    const handler = registerExec({ spawn });

    const first = callExec(handler, { commands: [command], cwd: '/repo' });
    const second = callExec(handler, { commands: [command], cwd: '/repo' });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.length).toBe(1);

    closeNext();
    const [firstRes, secondRes] = await Promise.all([first, second]);

    expect(firstRes.body.results[0].stdout).toBe('/repo/.git\n.git');
    expect(secondRes.body.results[0].stdout).toBe('/repo/.git\n.git');
    expect(calls.length).toBe(1);
  });

  it('returns the current request command for normalized cache hits', async () => {
    const firstCommand = 'git   rev-parse   --absolute-git-dir';
    const secondCommand = 'git rev-parse --absolute-git-dir';
    const { spawn, calls } = createSpawn({ stdoutByCommand: { [firstCommand]: '/repo/.git\n' } });
    const handler = registerExec({ spawn });

    const first = await callExec(handler, { commands: [firstCommand], cwd: '/repo' });
    const second = await callExec(handler, { commands: [secondCommand], cwd: '/repo' });

    expect(first.body.results[0].command).toBe(firstCommand);
    expect(second.body.results[0].command).toBe(secondCommand);
    expect(calls.length).toBe(1);
  });

  it('keys the cache by working directory', async () => {
    const command = 'git rev-parse --absolute-git-dir';
    const { spawn, calls } = createSpawn({ stdoutByCommand: { [command]: '/x/.git\n' } });
    const handler = registerExec({ spawn });

    await callExec(handler, { commands: [command], cwd: '/repo/a' });
    await callExec(handler, { commands: [command], cwd: '/repo/b' });

    expect(calls.length).toBe(2);
  });

  it('never caches non-allowlisted commands', async () => {
    const command = 'git status';
    const { spawn, calls } = createSpawn({ stdoutByCommand: { [command]: 'clean\n' } });
    const handler = registerExec({ spawn });

    await callExec(handler, { commands: [command], cwd: '/repo' });
    await callExec(handler, { commands: [command], cwd: '/repo' });

    expect(calls.length).toBe(2);
  });

  it('does not cache failed git-read results', async () => {
    const command = 'git rev-parse --absolute-git-dir';
    const { spawn, calls } = createSpawn({ stdoutByCommand: {}, exitCode: 128 });
    const handler = registerExec({ spawn });

    await callExec(handler, { commands: [command], cwd: '/repo/not-a-repo' });
    await callExec(handler, { commands: [command], cwd: '/repo/not-a-repo' });

    expect(calls.length).toBe(2);
  });

  it('disables caching when TTL is 0', async () => {
    process.env.YURI_GIT_READ_CACHE_TTL_MS = '0';
    const command = 'git rev-parse --absolute-git-dir';
    const { spawn, calls } = createSpawn({ stdoutByCommand: { [command]: '/repo/.git\n' } });
    const handler = registerExec({ spawn });

    await callExec(handler, { commands: [command], cwd: '/repo' });
    await callExec(handler, { commands: [command], cwd: '/repo' });

    expect(calls.length).toBe(2);
  });

  it('re-runs once a cached entry ages past the TTL', async () => {
    vi.useFakeTimers();
    try {
      const command = 'git rev-parse --absolute-git-dir';
      const { spawn, calls } = createSpawn({ stdoutByCommand: { [command]: '/repo/.git\n' } });
      const handler = registerExec({ spawn }); // default 30s TTL

      await callExec(handler, { commands: [command], cwd: '/repo' });
      vi.advanceTimersByTime(31_000);
      await callExec(handler, { commands: [command], cwd: '/repo' });

      // Stale entry is not served; a fresh subprocess fires.
      expect(calls.length).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the cache by evicting the least-recently-used entry past the count cap', async () => {
    const command = 'git rev-parse --absolute-git-dir';
    const { spawn, calls } = createSpawn(); // exit 0, empty stdout — still cacheable
    const handler = registerExec({ spawn });

    // Fill to the 500-entry ceiling with distinct working directories.
    for (let i = 0; i < 500; i += 1) {
      await callExec(handler, { commands: [command], cwd: `/repo/worktree-${i}` });
    }
    const afterFill = calls.length;
    expect(afterFill).toBe(500);

    // One more distinct dir evicts the oldest entry (/repo/worktree-0).
    await callExec(handler, { commands: [command], cwd: '/repo/worktree-overflow' });
    // Evicted entry must re-run; a surviving entry must still be served.
    await callExec(handler, { commands: [command], cwd: '/repo/worktree-0' });   // evicted -> spawns
    await callExec(handler, { commands: [command], cwd: '/repo/worktree-499' }); // cached  -> no spawn

    expect(calls.length).toBe(afterFill + 2);
  });
});

describe('fs raw download Content-Disposition', () => {
  it('uses RFC 5987 filename*= encoding for non-ASCII filenames on download', async () => {
    const fsPromises = {
      realpath: vi.fn(async (targetPath) => targetPath),
      stat: vi.fn(async () => ({ isFile: () => true, size: 6 })),
      readFile: vi.fn(async () => Buffer.from('content')),
    };
    const handler = registerRaw(fsPromises);

    const res = await callRaw(handler, {
      path: '/repo/文件.txt',
      download: 'true',
    });

    expect(res.statusCode).toBe(200);
    const cd = res.getHeader('content-disposition');
    expect(cd).toContain("filename*=UTF-8''");
    expect(cd).toContain(encodeURIComponent('文件.txt'));
    // ASCII fallback strips non-ASCII chars, leaving extension
    expect(cd).toContain('filename=".txt"');
  });

  it('uses plain filename for ASCII-only filenames on download', async () => {
    const fsPromises = {
      realpath: vi.fn(async (targetPath) => targetPath),
      stat: vi.fn(async () => ({ isFile: () => true, size: 6 })),
      readFile: vi.fn(async () => Buffer.from('content')),
    };
    const handler = registerRaw(fsPromises);

    const res = await callRaw(handler, { path: '/repo/readme.txt', download: 'true' });

    expect(res.statusCode).toBe(200);
    const cd = res.getHeader('content-disposition');
    expect(cd).toContain('filename="readme.txt"');
    expect(cd).toContain("filename*=UTF-8''readme.txt");
  });
});
