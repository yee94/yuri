import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { connectErrorKey, isCameraScanCancelled, parseDirectOrPairingScan } from './mobile-init-model';

const root = path.dirname(fileURLToPath(import.meta.url));
const connectionSurface = ts.createSourceFile('connection-surface.tsx', readFileSync(path.join(root, 'connection-surface.tsx'), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
const production = ts.transpileModule(connectionSurface.statements.filter(statement =>
  ts.isFunctionDeclaration(statement) && ['scanWelcomeConnection', 'redeemFromWelcome', 'connectDirectFromWelcome'].includes(statement.name?.text ?? ''),
).map(statement => statement.getText(connectionSurface).replace(/^export\s+/, '')).join('\n') + '\nscanWelcomeConnection;', {
  compilerOptions: { target: ts.ScriptTarget.ES2023 },
}).outputText;

function cell<T>(initial: T) {
  let value = initial;
  return Object.assign(() => value, { set: (next: T) => { value = next; } });
}

function fixture(readScan: () => Promise<string>) {
  const routes = [{ kind: 'root' }];
  const connect = vi.fn(async (_input: unknown) => ({ connections: [] }));
  const load = vi.fn(), refresh = vi.fn(), report = vi.fn();
  const welcomeError = cell<string | null>(null);
  const pendingPasswordTarget = cell<unknown>(null);
  const scan = runInNewContext(production, {
    nav: { routes: () => routes, push: (route: { kind: string }) => routes.push(route), popToRoot: () => routes.splice(1) },
    canScanQr: () => true,
    epoch: () => 1,
    welcomeScanInFlight: false,
    welcomeBusy: cell(false),
    welcomeError,
    pendingPasswordTarget,
    welcomeController: { pairingLink: cell(''), panel: cell(null) },
    native: (name: string, input: unknown) => name === 'camera.scan' ? readScan() : connect(input),
    platform: { os: 'ios' },
    connectionSnapshotFrom: (value: unknown) => value,
    loadConnections: load,
    refresh,
    t: (key: string) => key,
    connectErrorKey,
    isCameraScanCancelled,
    parseDirectOrPairingScan,
    report,
  }) as (options?: { fromConnectedHome: boolean }) => Promise<void>;
  return { scan, routes, connect, load, refresh, report, welcomeError, pendingPasswordTarget };
}

it.each([
  ['yuri://connect?v=2&p=fixture', { pairingLink: 'yuri://connect?v=2&p=fixture', url: '' }],
  ['https://fixture.example.invalid', { pairingLink: '', url: 'https://fixture.example.invalid' }],
])('scanning %s connects immediately from Home without pushing a confirmation form', async (code, target) => {
  const f = fixture(async () => code);
  await f.scan({ fromConnectedHome: true });
  expect(f.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
  expect(f.load).toHaveBeenCalledExactlyOnceWith({ forceReconnect: true });
  expect(f.refresh).toHaveBeenCalledTimes(1);
  expect(f.routes.map(route => route.kind)).toEqual(['root']);
});

it('from connected Home, only a Host password challenge opens the connection surface', async () => {
  const f = fixture(async () => 'https://fixture.example.invalid');
  f.connect.mockRejectedValueOnce('auth_required');
  await f.scan({ fromConnectedHome: true });
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(f.pendingPasswordTarget()).toMatchObject({ url: 'https://fixture.example.invalid' });
  expect(f.routes.map(route => route.kind)).toEqual(['root', 'connect']);
  expect(f.report).not.toHaveBeenCalled();
});

it('does not use a scan result after leaving its originating route', async () => {
  let finish!: (value: string) => void;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  const task = f.scan();
  f.routes.push({ kind: 'settings' });
  finish('https://fixture.example.invalid');
  await task;
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.routes.map(route => route.kind)).toEqual(['root', 'settings']);
});

it('ignores duplicate scan taps and returns silently when the camera is cancelled', async () => {
  let cancel!: (failure: string) => void;
  const readScan = vi.fn((): Promise<string> => new Promise((_resolve, reject) => { cancel = reject; }));
  const f = fixture(readScan);
  const pending = f.scan({ fromConnectedHome: true });
  await f.scan();
  cancel('camera_cancelled');
  await pending;
  expect(readScan).toHaveBeenCalledTimes(1);
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.welcomeError()).toBeNull();
  expect(f.report).not.toHaveBeenCalled();
});
