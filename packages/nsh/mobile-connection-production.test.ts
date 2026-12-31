import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import {
  connectErrorKey,
  isCameraScanCancelled,
  isSwarmAccountSignedIn,
  loginTicketErrorKey,
  parseLoginLink,
} from './mobile-init-model';
import { isMobileSwarmSelected } from './mobile-swarm-home';
import { record, text } from './model';
import type { SwarmStatus } from './swarm-types';

const ISSUER = 'a'.repeat(64);
const OTHER_ISSUER = 'c'.repeat(64);
const TICKET = 'b'.repeat(64);
const VALID_LOGIN_LINK = `yuri://login?issuer=${ISSUER}&ticket=${TICKET}`;
import { formatSwarmRecovery, parseSwarmRecovery, recoverSwarmAccount } from './swarm-account-input';
import { formatTandemLogin } from '../ui/src/lib/tandemLogin';
import { mapSwarmError } from './swarm-bridge';

const root = path.dirname(fileURLToPath(import.meta.url));
const connectionSurface = ts.createSourceFile('connection-surface.tsx', readFileSync(path.join(root, 'connection-surface.tsx'), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
const production = ts.transpileModule(connectionSurface.statements.filter(statement =>
  ts.isFunctionDeclaration(statement) && [
    'enterSwarmProjects',
    'notifyLoginError',
    'handleTandemLogin',
    'redeemFromWelcome',
    'scanWelcomeConnection',
  ].includes(statement.name?.text ?? ''),
).map(statement => statement.getText(connectionSurface).replace(/^export\s+/, '')).join('\n') + '\n({ scanWelcomeConnection, redeemFromWelcome, handleTandemLogin });', {
  compilerOptions: { target: ts.ScriptTarget.ES2023 },
}).outputText;

function cell<T>(initial: T) {
  let value = initial;
  return Object.assign(() => value, { set: (next: T) => { value = next; } });
}

function fixture(
  readScan: () => Promise<string>,
  options: {
    status?: SwarmStatus;
    confirmAction?: string | null;
    homePhase?: 'welcome' | 'connected';
    redeemResponse?: Record<string, unknown>;
    statusAfterRedeem?: SwarmStatus;
  } = {},
) {
  const routes: Array<Record<string, unknown>> = [{ kind: 'root' }];
  const tab = cell(2);
  let currentStatus: SwarmStatus = options.status ?? {
    available: true,
    connected: false,
    accountState: 'signed_out',
    issuerId: ISSUER,
    devices: [],
    vpnFree: true,
  };
  const swarmState: Record<string, unknown> = {
    displayName: 'Yuri iOS',
    busy: false,
    error: null as string | null,
    accountId: '',
    networkId: '',
    pendingJoinRequestId: null as string | null,
    recoveryKey: null as string | null,
    catalogPreview: null as unknown,
  };
  const swarmForm = {
    displayName: () => String(swarmState.displayName),
    busy: () => Boolean(swarmState.busy),
    inviteInput: () => String(swarmState.inviteInput ?? ''),
    recoveryBundle: () => null,
    error: () => swarmState.error as string | null,
    accountId: () => String(swarmState.accountId),
    networkId: () => String(swarmState.networkId),
    pendingJoinRequestId: () => swarmState.pendingJoinRequestId as string | null,
  };
  const setSwarmForm = (keyOrPatch: string | Record<string, unknown>, value?: unknown) => {
    if (typeof keyOrPatch === 'string') swarmState[keyOrPatch] = value;
    else Object.assign(swarmState, keyOrPatch);
  };
  const redeem = vi.fn(async (_action: string, _payload: Record<string, unknown>) => {
    if (options.statusAfterRedeem) currentStatus = options.statusAfterRedeem;
    return options.redeemResponse ?? {
      state: 'pending',
      accountId: 'acc-1',
      networkId: 'net-1',
      joinRequest: { requestId: 'jr-123' },
    };
  });
  const confirm = vi.fn(async () => ({ action: options.confirmAction === undefined ? 'confirm' : options.confirmAction }));
  const connect = vi.fn(async () => ({ connections: [] }));
  const refreshSwarm = vi.fn(async () => currentStatus);
  const refreshWelcome = vi.fn(async () => {});
  const welcomeError = cell<string | null>(null);
  const loginNotice = cell<{ kind: string; title: string } | null>(null);
  const pendingPasswordTarget = cell<unknown>(null);
  const welcomeController = { pairingLink: cell(''), panel: cell<string | null>(null) };
  let generation = 1;
  const connection = cell<{ id: string } | null>(null);
  const suspend = () => { generation++; };
  const api = runInNewContext(production, {
    nav: {
      routes: () => routes,
      push: (route: Record<string, unknown>) => routes.push(route),
      popToRoot: () => routes.splice(1),
    },
    canScanQr: () => true,
    epoch: () => generation,
    app: { connection, tab },
    welcomeScanInFlight: false,
    loginRedeemInFlight: false,
    welcomeBusy: cell(false),
    welcomeError,
    loginNotice,
    pendingPasswordTarget,
    welcomeController,
    swarmForm,
    setSwarmForm,
    swarmStatus: () => currentStatus,
    refreshSwarmStatus: refreshSwarm,
    refreshWelcomeSwarm: refreshWelcome,
    homeSurface: () => ({ phase: options.homePhase ?? 'welcome' }),
    formatTandemLogin,
    showNativeConfirm: confirm,
    swarmAccountAction: redeem,
    native: (name: string) => name === 'camera.scan' ? readScan() : connect(),
    platform: { os: 'ios' },
    t: (key: string) => key,
    record,
    text,
    connectErrorKey,
    isCameraScanCancelled,
    isSwarmAccountSignedIn,
    isMobileSwarmSelected,
    loginTicketErrorKey,
    parseLoginLink,
  }) as {
    scanWelcomeConnection: (opts?: { fromConnectedHome?: boolean }) => Promise<void>;
    redeemFromWelcome: (link: string, opts?: { fromSheet?: boolean }) => Promise<void>;
    handleTandemLogin: (login: { issuerId: string; ticket: string }, opts?: { source?: 'deeplink' | 'scan' | 'paste' }) => Promise<boolean>;
  };
  return {
    scan: api.scanWelcomeConnection,
    redeemLink: api.redeemFromWelcome,
    handleLogin: api.handleTandemLogin,
    routes,
    tab,
    redeem,
    confirm,
    connect,
    welcomeError,
    loginNotice,
    welcomeController,
    swarmState,
    suspend,
    connection,
  };
}

it('redeems login ticket after camera permission prompt suspended runtime mid-scan without another prompt', async () => {
  const f = fixture(async () => { f.suspend(); return VALID_LOGIN_LINK; });
  await f.scan();
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.redeem).toHaveBeenCalledExactlyOnceWith('redeemLoginTicket', {
    ticket: TICKET,
    issuerId: ISSUER,
  });
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.swarmState.pendingJoinRequestId).toBe('jr-123');
  expect(f.swarmState.accountId).not.toBe('acc-1');
  expect(f.swarmState.networkId).not.toBe('net-1');
  expect(f.welcomeController.panel()).toBeNull();
});

it('external login links only prefill the login form and never submit or replace an existing draft', async () => {
  const f = fixture(async () => VALID_LOGIN_LINK);
  await f.handleLogin({ issuerId: ISSUER, ticket: TICKET }, { source: 'deeplink' });
  await f.handleLogin({ issuerId: ISSUER, ticket: 'd'.repeat(64) }, { source: 'deeplink' });
  expect(f.swarmState.inviteInput).toBe(VALID_LOGIN_LINK);
  expect(f.welcomeController.panel()).toBe('swarm');
  expect(f.redeem).not.toHaveBeenCalled();
});

it('blocks implicit account switch when Swarm account is already signed in', async () => {
  const f = fixture(async () => VALID_LOGIN_LINK, {
    homePhase: 'connected',
    status: {
      available: true,
      connected: true,
      accountState: 'active',
      issuerId: ISSUER,
      self: { issuerId: ISSUER, accountId: 'existing', networkId: 'net-existing', appId: 'yuri', deviceId: 'd1', instanceId: 'i1' },
      devices: [],
      vpnFree: true,
    },
  });
  await f.scan({ fromConnectedHome: true });
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.redeem).not.toHaveBeenCalled();
  expect(f.welcomeError()).toBe('settings.swarm.login.alreadySignedIn');
  expect(f.loginNotice()).toEqual({ kind: 'error', title: 'settings.swarm.login.alreadySignedIn' });
});

it('rejects untrusted issuerId before confirmation and before submitting ticket', async () => {
  const f = fixture(async () => `yuri://login?issuer=${OTHER_ISSUER}&ticket=${TICKET}`);
  await f.scan();
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.redeem).not.toHaveBeenCalled();
  expect(f.welcomeError()).toBe('settings.swarm.login.invalid');
});

it('pushes connect swarm approval route without ticket when scanning from connected legacy home', async () => {
  const f = fixture(async () => VALID_LOGIN_LINK, { homePhase: 'connected' });
  await f.scan({ fromConnectedHome: true });
  expect(f.redeem).toHaveBeenCalledTimes(1);
  expect(f.routes).toEqual([{ kind: 'root' }, { kind: 'connect', initialPanel: 'swarm' }]);
  expect(JSON.stringify(f.routes)).not.toContain(TICKET);
});

it('enters ProjectsHome directly when Swarm becomes active after redemption', async () => {
  const f = fixture(async () => VALID_LOGIN_LINK, {
    homePhase: 'connected',
    redeemResponse: { state: 'active', accountId: 'acc-1', networkId: 'net-1' },
    statusAfterRedeem: {
      available: true,
      connected: true,
      accountState: 'active',
      issuerId: ISSUER,
      self: { issuerId: ISSUER, accountId: 'acc-1', networkId: 'net-1', appId: 'yuri', deviceId: 'd1', instanceId: 'i1' },
      devices: [],
      vpnFree: true,
    },
  });
  f.routes.push({ kind: 'settings' });
  await f.scan({ fromConnectedHome: true });
  expect(f.routes).toEqual([{ kind: 'root' }]);
  expect(f.tab()).toBe(0);
  expect(f.welcomeController.panel()).toBeNull();
});

it('rejects legacy yuri://connect and plain server URLs on scan', async () => {
  for (const invalid of ['yuri://connect?v=2&p=fixture', 'https://fixture.example.invalid']) {
    const f = fixture(async () => invalid, { homePhase: 'connected' });
    await f.scan({ fromConnectedHome: true });
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.redeem).not.toHaveBeenCalled();
    expect(f.welcomeError()).toBe('settings.swarm.login.invalid');
    expect(f.loginNotice()).toEqual({ kind: 'error', title: 'settings.swarm.login.invalid' });
  }
});

it('does not use a scan result after the selected connection or originating route changed', async () => {
  const f1 = fixture(async () => { f1.connection.set({ id: 'other' }); return VALID_LOGIN_LINK; });
  await f1.scan();
  expect(f1.confirm).not.toHaveBeenCalled();
  expect(f1.redeem).not.toHaveBeenCalled();

  let finish!: (value: string) => void;
  const f2 = fixture(() => new Promise(resolve => { finish = resolve; }));
  const task = f2.scan();
  f2.routes.push({ kind: 'settings' });
  finish(VALID_LOGIN_LINK);
  await task;
  expect(f2.confirm).not.toHaveBeenCalled();
  expect(f2.redeem).not.toHaveBeenCalled();
});

it('ignores duplicate scan taps and returns silently when camera is cancelled on iOS or Android', async () => {
  let cancel!: (failure: string) => void;
  const readScan = vi.fn((): Promise<string> => new Promise((_resolve, reject) => { cancel = reject; }));
  const f = fixture(readScan);
  const pending = f.scan({ fromConnectedHome: true });
  await f.scan();
  cancel('camera_cancelled');
  await pending;
  expect(readScan).toHaveBeenCalledTimes(1);
  expect(f.redeem).not.toHaveBeenCalled();
  expect(f.welcomeError()).toBeNull();
  expect(f.loginNotice()).toBeNull();

  const fAndroid = fixture(async () => { throw new Error('camera_scan_cancelled'); });
  await fAndroid.scan({ fromConnectedHome: true });
  expect(fAndroid.redeem).not.toHaveBeenCalled();
  expect(fAndroid.welcomeError()).toBeNull();
  expect(fAndroid.loginNotice()).toBeNull();
});

it('connection-surface Swarm flow isolates invites from directory/keys, formats complete YR1 recovery bundle, and retries stale_membership via recoverSwarmAccount', async () => {
  const swarmStatements = connectionSurface.statements.filter(statement => {
    if (ts.isFunctionDeclaration(statement)) {
      return ['refreshWelcomeSwarm', 'runSwarmWelcomeAction'].includes(statement.name?.text ?? '');
    }
    if (ts.isVariableStatement(statement)) {
      const txt = statement.getText(connectionSurface);
      return txt.startsWith('const [swarmForm') || txt.startsWith('const welcomeSwarmProps');
    }
    return false;
  });
  const swarmCode = ts.transpileModule(
    swarmStatements.map(s => s.getText(connectionSurface).replace(/^export\s+/, '')).join('\n') +
      '\n({ welcomeSwarmProps });',
    { compilerOptions: { target: ts.ScriptTarget.ES2023 } },
  ).outputText;

  function makeStore<T extends Record<string, unknown>>(initial: T) {
    const state = { ...initial };
    const getters = Object.fromEntries(Object.keys(initial).map(k => [k, () => state[k]]));
    const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
      if (typeof keyOrPatch === 'string') (state as Record<string, unknown>)[keyOrPatch] = value;
      else Object.assign(state, keyOrPatch);
    };
    return [getters, set] as const;
  }

  const panel = cell<string | null>(null);
  const currentStatus = cell<Record<string, unknown>>({
    available: true,
    connected: false,
    accountState: 'signed_out',
    hasBuiltInProfile: true,
    usingBuiltInProfile: true,
    directoryUrl: 'https://builtin.example.test',
    issuerId: 'a'.repeat(64),
    devices: [],
    vpnFree: true,
  });
  const configureSwarm = vi.fn(async () => currentStatus());
  const swarmAccountAction = vi.fn();
  const refreshSwarmStatus = vi.fn(async () => currentStatus());
  const startWatch = vi.fn(async () => {});

  const { welcomeSwarmProps } = runInNewContext(swarmCode, {
    URL,
    createStore: makeStore,
    welcomeController: { panel },
    swarmStatus: currentStatus,
    refreshSwarmStatus,
    getNativeSwarmTransport: () => ({ startWatch }),
    configureSwarm,
    swarmAccountAction,
    retireSwarmAccount: vi.fn(async () => {}),
    resolveMobileSwarmIdentity: () => null,
    parseLoginLink,
    enterSwarmProjects: () => panel.set(null),
    formatSwarmRecovery,
    parseSwarmRecovery,
    recoverSwarmAccount,
    record,
    text,
    t: (key: string) => key,
  }) as {
    welcomeSwarmProps: {
      mode: () => string;
      inviteInput: () => string;
      setInviteInput: (v: string) => void;
      accountId: () => string;
      setAccountId: (v: string) => void;
      recoveryInput: () => string;
      setRecoveryInput: (v: string) => void;
      recoveryBundle: () => string | null;
      pendingJoinRequestId: () => string | null;
      directoryUrl: () => string;
      issuerId: () => string;
      error: () => string | null;
      onSignIn: () => Promise<void>;
      onRegister: () => Promise<void>;
      onRecover: () => Promise<void>;
      onCancelPending: () => void;
      onConfirmRecovery: () => void;
      onRefresh: () => Promise<void>;
    };
  };

  panel.set('swarm');
  welcomeSwarmProps.setInviteInput('yuri://tandem?accountId=studio&networkId=net-1&directoryUrl=https://evil.example');
  await welcomeSwarmProps.onSignIn();
  expect(welcomeSwarmProps.error()).toBe('settings.swarm.login.invalid');
  expect(welcomeSwarmProps.directoryUrl()).toBe('');
  expect(welcomeSwarmProps.issuerId()).toBe('');
  expect(configureSwarm).not.toHaveBeenCalled();
  expect(swarmAccountAction).not.toHaveBeenCalled();
  currentStatus.set({ ...currentStatus(), pendingJoinRequestId: 'jr-100' });
  await welcomeSwarmProps.onRefresh();
  expect(welcomeSwarmProps.pendingJoinRequestId()).toBe('jr-100');

  // Cancel pending stays dismissed across refresh
  welcomeSwarmProps.onCancelPending();
  expect(welcomeSwarmProps.pendingJoinRequestId()).toBeNull();
  await welcomeSwarmProps.onRefresh();
  expect(welcomeSwarmProps.pendingJoinRequestId()).toBeNull();

  // 3. Register sends ONLY { accountId } and formats full YR1 recovery bundle
  const recKey = 'cd'.repeat(32);
  swarmAccountAction.mockResolvedValueOnce({
    state: 'active',
    networkId: 'net-reg-1',
    accountRecoveryKey: recKey,
    membershipEpoch: 1,
  });
  currentStatus.set({
    ...currentStatus(),
    connected: true,
    accountState: 'active',
    pendingJoinRequestId: undefined,
    self: { issuerId: 'a'.repeat(64), accountId: 'owner', networkId: 'net-reg-1', appId: 'yuri', deviceId: 'd1', instanceId: 'i1' },
  });
  welcomeSwarmProps.setAccountId('owner');
  await welcomeSwarmProps.onRegister();
  expect(swarmAccountAction).toHaveBeenLastCalledWith('register', { accountId: 'owner' });
  const expectedBundle = formatSwarmRecovery({
    accountId: 'owner',
    networkId: 'net-reg-1',
    accountRecoveryKey: recKey,
    membershipEpoch: 1,
  });
  expect(welcomeSwarmProps.recoveryBundle()).toBe(expectedBundle);
  // Sheet stays open until user confirms saved
  expect(panel()).toBe('swarm');
  welcomeSwarmProps.onConfirmRecovery();
  expect(welcomeSwarmProps.recoveryBundle()).toBeNull();
  expect(panel()).toBeNull();

  // 4. Recover rejects invite code, and retries stale_membership via recoverSwarmAccount
  welcomeSwarmProps.setRecoveryInput(VALID_LOGIN_LINK);
  const callsBeforeInvalid = swarmAccountAction.mock.calls.length;
  await welcomeSwarmProps.onRecover();
  expect(swarmAccountAction.mock.calls.length).toBe(callsBeforeInvalid);
  expect(welcomeSwarmProps.error()).toBe('settings.swarm.account.invalidRecovery');

  const recoverEpochs: number[] = [];
  swarmAccountAction.mockImplementation(async (action: string, payload: Record<string, unknown>) => {
    if (action === 'recover') {
      const epoch = Number(payload.expectedEpoch);
      recoverEpochs.push(epoch);
      if (epoch < 3) {
        throw mapSwarmError(new Error('stale_membership: recover failed'));
      }
      return { state: 'active', membershipEpoch: epoch };
    }
    return {};
  });
  welcomeSwarmProps.setRecoveryInput(expectedBundle);
  await welcomeSwarmProps.onRecover();
  expect(recoverEpochs).toEqual([1, 2, 3]);
  expect(welcomeSwarmProps.error()).toBeNull();
  expect(welcomeSwarmProps.recoveryInput()).toBe('');
});
