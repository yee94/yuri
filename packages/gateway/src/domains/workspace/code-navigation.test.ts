import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GatewayConfigLive } from '../../core/config.ts';
import { NativeEngineLive } from '../../core/native-engine.ts';
import { GatewayRouter } from '../../core/router.ts';
import { SqliteManagerLive } from '../../core/sqlite.ts';
import {
  WorkspaceConfigOps,
  WorkspaceConfigOpsLive,
  type WorkspaceConfigOpsRegistration,
} from './index.ts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-code-nav ')));
const dataDir = path.join(root, 'data');
const project = path.join(root, 'project space');
const outside = path.join(root, 'outside');
const runtimeDir = path.join(root, 'runtime');
const mockLspScript = path.join(root, 'mock-lsp.mjs');

const router = new GatewayRouter();
let services: WorkspaceConfigOpsRegistration;

const runtime = ManagedRuntime.make(
  WorkspaceConfigOpsLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(NativeEngineLive, SqliteManagerLive).pipe(
        Layer.provideMerge(
          GatewayConfigLive({
            dataDir,
            runtime: 'test',
            opencodeWorkspaceDir: runtimeDir,
          }),
        ),
      ),
    ),
  ),
);

async function call(method: string, url: string, payload?: unknown) {
  const response = await Effect.runPromise(
    router.handle(
      new Request(`http://gateway.test${url}`, {
        method,
        headers: payload === undefined ? {} : { 'Content-Type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
    ),
  );
  return {
    status: response.status,
    json: await response.json().catch(() => null),
  };
}

beforeAll(async () => {
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // Symlink workspace node_modules/typescript so embedded TS service can be tested cleanly.
  const repoTsDir = path.resolve(process.cwd(), 'node_modules', 'typescript');
  if (fs.existsSync(repoTsDir)) {
    fs.mkdirSync(path.join(project, 'node_modules'), { recursive: true });
    fs.symlinkSync(repoTsDir, path.join(project, 'node_modules', 'typescript'), 'dir');
  }

  fs.writeFileSync(
    path.join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
      },
      include: ['src/**/*.ts'],
    }),
  );

  fs.writeFileSync(
    path.join(project, 'src', 'math.ts'),
    [
      'export interface PriceInput {',
      '  amount: number;',
      '}',
      '',
      'export function computeTotal(input: PriceInput): number {',
      '  return input.amount * 2;',
      '}',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(project, 'src', 'barrel.ts'),
    `export { computeTotal } from './math';\n`,
  );

  fs.writeFileSync(
    path.join(project, 'src', 'app.ts'),
    [
      `import { computeTotal as calc } from './barrel';`,
      '',
      'function formatResult(v: number): string {',
      '  return String(v);',
      '}',
      '',
      'export function run() {',
      '  return formatResult(calc({ amount: 21 }));',
      '}',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(project, 'src', 'worker.rs'),
    [
      'fn helper_task() -> i32 {',
      '    42',
      '}',
      '',
      'pub fn run_worker() -> i32 {',
      '    helper_task()',
      '}',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(project, 'src', 'other.rs'),
    ['pub fn remote_symbol() -> i32 {', '    7', '}'].join('\n'),
  );

  fs.writeFileSync(path.join(outside, 'secret.ts'), 'export const secretToken = "nope";\n');

  // Minimal compliant JSON-RPC stdio LSP server for deterministic Track 1 tests.
  fs.writeFileSync(
    mockLspScript,
    `
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

let buf = Buffer.alloc(0);
const mode = process.env.MOCK_LSP_MODE || 'normal';
const outsideFile = process.env.MOCK_OUTSIDE_FILE || '';
const projectDir = process.env.MOCK_PROJECT_DIR || '';

function send(obj) {
  const body = JSON.stringify(obj);
  const header = 'Content-Length: ' + Buffer.byteLength(body, 'utf8') + '\\r\\n\\r\\n';
  process.stdout.write(header + body);
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) return;
    const header = buf.subarray(0, idx).toString('ascii');
    const m = /content-length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.subarray(idx + 4); continue; }
    const len = parseInt(m[1], 10);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      const reply = () => send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { definitionProvider: true } } });
      if (mode === 'slow-init') setTimeout(reply, 1200);
      else reply();
    } else if (msg.method === 'textDocument/definition') {
      const targetPath = path.join(projectDir, 'src', 'other.rs');
      const items = [
        {
          originSelectionRange: { start: { line: msg.params.position.line, character: 4 }, end: { line: msg.params.position.line, character: 15 } },
          targetUri: pathToFileURL(targetPath).href,
          targetRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 20 } },
          targetSelectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 20 } },
        },
      ];
      if (outsideFile) {
        items.push({
          targetUri: pathToFileURL(outsideFile).href,
          targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
          targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
        });
      }
      send({ jsonrpc: '2.0', id: msg.id, result: items });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
  );

  // Register workspace with project root in settings.
  const workspaceOps = await runtime.runPromise(WorkspaceConfigOps);
  services = workspaceOps.register(router, {
    codeNavigation: {
      maxLspServers: 1,
      hoverTimeoutMs: 250,
      jumpTimeoutMs: 1200,
      resolveLspCommand: (languageId) => {
        if (languageId === 'rust') {
          return {
            command: process.execPath,
            args: [mockLspScript],
            languageId,
            serverKey: 'rust',
          };
        }
        return null;
      },
      spawnLsp: ((cmd: string, args: string[], opts: Record<string, unknown>) => {
        const { spawn } = require('node:child_process');
        return spawn(cmd, args, {
          ...opts,
          env: {
            ...process.env,
            MOCK_PROJECT_DIR: project,
            MOCK_OUTSIDE_FILE: path.join(outside, 'secret.ts'),
          },
        });
      }) as unknown as typeof import('node:child_process').spawn,
    },
  });

  await services.settings.persist({
    projects: [{ id: 'p1', path: project, label: 'Project Space' }],
  });
});

afterAll(async () => {
  await services.close();
  await runtime.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Gateway code navigation (dual-track LSP + embedded TS + static fallback)', () => {
  it('resolves cross-file aliased TypeScript symbol via embedded TS service', async () => {
    const appFile = path.join(project, 'src', 'app.ts');
    // Line 7: '  return formatResult(calc({ amount: 21 }));' -> 'calc' starts at col 22
    const res = await call('POST', '/api/code/definition', {
      directory: project,
      path: appFile,
      line: 7,
      column: 23,
      mode: 'jump',
    });

    expect(res.status).toBe(200);
    expect(res.json.source).toBe('ts-service');
    expect(res.json.symbol).toBe('calc');
    expect(res.json.locations.length).toBeGreaterThanOrEqual(1);
    const target = res.json.locations.find((l: { relativePath: string }) => l.relativePath.endsWith('math.ts'));
    expect(target).toBeDefined();
    expect(target.range.start.line).toBe(4);
    expect(target.preview).toContain('computeTotal');
  });

  it('resolves import specifier path directly', async () => {
    const appFile = path.join(project, 'src', 'app.ts');
    // Line 0: `import { computeTotal as calc } from './barrel';` -> './barrel' starts around col 38
    const res = await call('POST', '/api/code/definition', {
      directory: project,
      path: appFile,
      line: 0,
      column: 41,
      mode: 'jump',
    });

    expect(res.status).toBe(200);
    expect(res.json.locations.length).toBeGreaterThanOrEqual(1);
    expect(res.json.locations[0].relativePath).toBe(path.join('src', 'barrel.ts'));
  });

  it('resolves via real JSON-RPC LSP over stdio and filters out outside-workspace locations', async () => {
    const rustFile = path.join(project, 'src', 'worker.rs');
    // Line 5: '    helper_task()'
    const res = await call('POST', '/api/code/definition', {
      directory: project,
      path: rustFile,
      line: 5,
      column: 6,
      mode: 'jump',
    });

    expect(res.status).toBe(200);
    expect(res.json.source).toBe('lsp');
    expect(res.json.locations).toHaveLength(1);
    expect(res.json.locations[0].relativePath).toBe(path.join('src', 'other.rs'));
    expect(res.json.locations[0].range.start).toEqual({ line: 0, column: 7 });
    // Outside-workspace target returned by mock LSP must be stripped.
    expect(
      res.json.locations.some((loc: { path: string }) => loc.path.includes('secret.ts')),
    ).toBe(false);
    expect(services.codeNavigation.activeLspCount()).toBe(1);
  });

  it('supports unsaved dirty content override without reading stale disk content', async () => {
    const appFile = path.join(project, 'src', 'app.ts');
    const dirtyContent = [
      'function freshLocalHelper() { return 1; }',
      'export const x = freshLocalHelper();',
    ].join('\n');

    const res = await call('POST', '/api/code/definition', {
      directory: project,
      path: appFile,
      line: 1,
      column: 20,
      content: dirtyContent,
      mode: 'jump',
    });

    expect(res.status).toBe(200);
    expect(res.json.locations.length).toBeGreaterThanOrEqual(1);
    expect(res.json.locations[0].path).toBe(appFile);
    expect(res.json.locations[0].range.start.line).toBe(0);
  });

  it('enforces workspace read boundary and validates line/column', async () => {
    const outsideRes = await call('POST', '/api/code/definition', {
      directory: project,
      path: path.join(outside, 'secret.ts'),
      line: 0,
      column: 14,
      mode: 'jump',
    });
    expect(outsideRes.status).toBe(403);

    const badPos = await call('POST', '/api/code/definition', {
      directory: project,
      path: path.join(project, 'src', 'app.ts'),
      line: -1,
      column: 0,
    });
    expect(badPos.status).toBe(400);
  });

  it('exposes capabilities endpoint with active server counts', async () => {
    const res = await call('GET', `/api/code/capabilities?directory=${encodeURIComponent(project)}`);
    expect(res.status).toBe(200);
    expect(res.json.definition).toBe(true);
    expect(res.json.dualTrack).toBe(true);
    expect(res.json.activeLspServers.length).toBe(1);
    expect(res.json.availableLsp.rust).toBe(process.execPath);
  });

  it('falls back cleanly to static resolver when embedded TS and LSP are absent', async () => {
    const staticRouter = new GatewayRouter();
    const workspaceOps = await runtime.runPromise(WorkspaceConfigOps);
    const staticServices = workspaceOps.register(staticRouter, {
      codeNavigation: {
        enableEmbeddedTs: false,
        resolveLspCommand: () => null,
      },
    });
    try {
      const req = new Request('http://gateway.test/api/code/definition', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          directory: project,
          path: path.join(project, 'src', 'app.ts'),
          line: 7,
          column: 23, // calc -> barrel -> math.ts computeTotal
          mode: 'jump',
        }),
      });
      const response = await Effect.runPromise(staticRouter.handle(req));
      const payload = await response.json();
      expect(response.status).toBe(200);
      expect(payload.source).toBe('static');
      expect(payload.locations.length).toBeGreaterThanOrEqual(1);
      expect(payload.locations[0].relativePath).toBe(path.join('src', 'math.ts'));
      expect(payload.locations[0].range.start.line).toBe(4);
    } finally {
      await staticServices.close();
    }
  });

  it('degrades to static fallback with lspWarming when LSP initialize exceeds hover timeout', async () => {
    const slowRouter = new GatewayRouter();
    const workspaceOps = await runtime.runPromise(WorkspaceConfigOps);
    const slowServices = workspaceOps.register(slowRouter, {
      codeNavigation: {
        hoverTimeoutMs: 120,
        resolveLspCommand: (languageId) =>
          languageId === 'rust'
            ? { command: process.execPath, args: [mockLspScript], languageId, serverKey: 'rust' }
            : null,
        spawnLsp: ((cmd: string, args: string[], opts: Record<string, unknown>) => {
          const { spawn } = require('node:child_process');
          return spawn(cmd, args, {
            ...opts,
            env: {
              ...process.env,
              MOCK_LSP_MODE: 'slow-init',
              MOCK_PROJECT_DIR: project,
            },
          });
        }) as unknown as typeof import('node:child_process').spawn,
      },
    });
    try {
      const req = new Request('http://gateway.test/api/code/definition', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          directory: project,
          path: path.join(project, 'src', 'worker.rs'),
          line: 5,
          column: 6, // helper_task -> local fn at line 0
          mode: 'hover',
        }),
      });
      const response = await Effect.runPromise(slowRouter.handle(req));
      const payload = await response.json();
      expect(response.status).toBe(200);
      expect(payload.source).toBe('static');
      expect(payload.lspWarming).toBe(true);
      expect(payload.locations.length).toBeGreaterThanOrEqual(1);
      expect(payload.locations[0].range.start.line).toBe(0);
    } finally {
      await slowServices.close();
    }
  });
});
