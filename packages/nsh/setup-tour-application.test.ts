import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createSetupTour, type SetupTourStep } from './setup-tour-core';
import { createSetupTourProgress } from './setup-tour-progress';
import { createResourceConnectionClear } from './resource-retirement';
import { createWideNavigation } from './wide-navigation';
import { tabForWideOnlyDetailRoute } from './wide-shell';
import { directResourcePreviewKind, resourcePath, resourceWithin } from './resources-model';

const root = path.dirname(fileURLToPath(import.meta.url));
/** Actual application's command/navigation closures, with inert uncalled
 * component imports. No NSH engine, Host request or alternate renderer. */
function application() {
  type Route = { kind: string; owner?: Owner; directory?: string; [key: string]: unknown };
  type Owner = { controller: ReturnType<typeof createSetupTour>; directory?: string };
  const unexpected = () => { throw new Error('Unexpected application fixture dependency invocation'); };
  const modules: Record<string, Record<string, unknown>> = {};
  const sourceFiles = ['app-navigation.ts', 'workspace-surfaces.tsx', 'setup-tour-surface.tsx'] as const;
  const sources = Object.fromEntries(sourceFiles.map(file => [file, readFileSync(path.join(root, file), 'utf8')])) as Record<(typeof sourceFiles)[number], string>;
  for (const file of sourceFiles) {
    const syntax = ts.createSourceFile(file, sources[file], ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
    for (const statement of syntax.statements) if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      const module: Record<string, unknown> = modules[specifier] ?? {};
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) if (!element.isTypeOnly) {
        const name = element.propertyName?.text ?? element.name.text;
        module[name] ??= () => { throw new Error(`Unexpected application fixture dependency: ${statement.moduleSpecifier.getText(syntax)}.${name}`); };
      }
      modules[specifier] = module;
    }
  }
  const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set(next: T) { value = next; } }); };
  let routes: Route[] = [], serial = 0, online = true;
  const connection = { id: 'fixture-app', url: 'https://example.invalid', authorizationID: 'synthetic-auth' };
  const storage: Record<string, string> = {}, storageWrites: string[] = [], requests: unknown[] = [];
  const operation = { scope: { hostID: connection.id, lease: 'synthetic-lease' }, generation: 1, current: () => online, request: async (...args: unknown[]) => { requests.push(args); throw new Error('Unexpected Host request'); } };
  const nav = { routes: () => routes, push(route: Route) { routes.push(route); }, pop() { if (routes.length > 1) routes.pop(); }, popToRoot() { routes = routes.slice(0, 1); }, setRoutes(value: Route[]) { routes = [...value]; }, remove(route: Route) { routes = routes.filter(item => item !== route); } };
  const storageAPI = { getItem: async (key: string) => storage[key] ?? null, setItem: async (key: string, value: string) => { storageWrites.push(key); storage[key] = value; } };
  modules.nsh = { ...modules.nsh, signal, computed: <T>(read: () => T) => read, Storage: storageAPI, batch: (work: () => void) => work() };
  modules['./resource-retirement'] = { createResourceConnectionClear };
  let stacks = 0, wide = false;
  // The first stack is the main navigation; later ones (the wide detail pane) stay independent of it.
  const detachedStack = (initial: Route[]) => { let own = [...initial]; return { routes: () => own, push(route: Route) { own.push(route); }, pop() { own.pop(); }, popToRoot() { own = own.slice(0, 1); }, setRoutes(value: Route[]) { own = [...value]; }, remove(route: Route) { own = own.filter(item => item !== route); } }; };
  modules['nsh/base'] = { ...modules['nsh/base'], createNavStack: (initial: Route[]) => { if (stacks++) return detachedStack(initial); routes = [...initial]; return nav; } };
  modules['./wide-layout'] = { ...modules['./wide-layout'], wideLayout: () => wide, inSidePane: () => false };
  modules['./wide-navigation'] = { createWideNavigation };
  modules['./wide-shell'] = { tabForWideOnlyDetailRoute };
  modules['./resources-model'] = { directResourcePreviewKind, resourcePath, resourceWithin };
  const tab = signal(0);
  modules['./state'] = { ...modules['./state'], epoch: () => 1, captureHostOperation: () => operation, app: { connection: () => connection, projects: () => [], tab }, run: async (work: () => Promise<unknown>) => work(), report: unexpected };
  modules['./model'] = { ...modules['./model'], id: () => `synthetic-owner-${++serial}` };
  modules['./i18n'] = { t: (key: string) => key };
  modules['./settings'] = { ...modules['./settings'], SETTINGS_ENTRIES: [] };
  modules['./settings-entries'] = { ...modules['./settings-entries'], SETTINGS_ENTRIES: [] };
  modules['./page-operations'] = { createPageOperations: (active: () => boolean) => ({ operation: () => active() ? operation : null }) };
  modules['./kit'] = {
    createScopeLane: (opts?: { active?: () => boolean }) => ({ lane: () => (opts?.active ? opts.active() : true) ? operation : null, displayCurrent: () => true, current: () => operation.current() }),
    createStore: <T extends Record<string, unknown>>(initial: T) => {
      const entries = Object.fromEntries(Object.keys(initial).map(key => [key, signal(initial[key])])) as Record<string, ReturnType<typeof signal>>;
      const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
        if (typeof keyOrPatch === 'string') entries[keyOrPatch]?.set(value);
        else for (const [k, v] of Object.entries(keyOrPatch)) entries[k]?.set(v);
      };
      return [entries, set];
    },
  };
  modules['./kit/scope'] = modules['./kit'];
  modules['./kit/store'] = modules['./kit'];
  modules['./features-bot-defaults'] = { ...modules['./features-bot-defaults'], createBotCreationContext: () => ({ snapshot: () => undefined }) };
  modules['./read-swr'] = { createReadSWR: () => ({ load: async () => false, invalidate: () => {} }) };
  modules['./setup-tour-progress'] = { createSetupTourProgress };
  modules['./setup-tour'] = { ...modules['./setup-tour'], createNativeSetupTour: (input: { step?: SetupTourStep; directory?: string; onMove: (step: SetupTourStep) => void; onClose: () => void }) => createSetupTour({ ...input, current: operation.current, send: operation.request }) };
  const load = (file: (typeof sourceFiles)[number], extra = '') => {
    const exports: Record<string, unknown> = {};
    const compiled = ts.transpileModule(sources[file] + extra, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' } }).outputText;
    vm.runInNewContext(compiled, { exports, jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }), require: (name: string) => { if (!(name in modules)) throw new Error('Unlisted application dependency ' + name); return modules[name]; } });
    return exports;
  };
  const appNav = load('app-navigation.ts');
  modules['./app-navigation'] = appNav;
  const workspace = load('workspace-surfaces.tsx');
  modules['./workspace-surfaces'] = workspace;
  const tour = load('setup-tour-surface.tsx', '\nexport const tourInternalFixture = { tourOwners, tourRootOperation };');
  const tourInternal = tour.tourInternalFixture as { tourOwners: Set<Owner>; tourRootOperation: { set: (value: typeof operation) => void } };
  const openSetupTour = tour.openSetupTour as (directory?: string) => Promise<void>;
  const rawProjectSearchCommands = appNav.projectSearchCommands as (options: { directory?: string; onOpenSetupTour: (directory?: string) => Promise<void> }) => Array<{ id: string; title: string; onSelect: () => void }>;
  const fixture = {
    nav: appNav.nav,
    projectSearchCommands: (directory?: string) => rawProjectSearchCommands({ directory, onOpenSetupTour: openSetupTour }),
    openSetupTour,
    closeTour: tour.closeTour as (owner: Owner) => void,
    tourOwners: tourInternal.tourOwners,
    tourRootOperation: tourInternal.tourRootOperation,
    settingsCallbacks: appNav.settingsCallbacks as { onOpen: (route: { page: string }) => void },
    detailNav: appNav.detailNav as { routes: () => Route[]; setRoutes: (value: Route[]) => void },
    sideNav: appNav.sideNav as { routes: () => Route[]; setRoutes: (value: Route[]) => void },
    leftSidebarHidden: appNav.leftSidebarHidden as ReturnType<typeof signal<boolean>>,
    toggleWideSidebar: appNav.toggleWideSidebar as () => void,
    openWideMainTab: appNav.openWideMainTab as (kind: 'assistant-home' | 'scheduled-home' | 'usage-insights') => void,
    wideNavigation: appNav.wideNavigation as { migrate: () => void },
    appTab: tab,
    showChat: appNav.showChat as (route: Route) => void,
    openChildChat: appNav.openChildChat as (target: Record<string, unknown>, options?: { fromSide?: boolean }) => void,
    isDisplayedRouteOnTop: appNav.isDisplayedRouteOnTop as (route: Route) => boolean,
    openResourceFile: appNav.openResourceFile as (path: string, directory: string) => void,
    revealChatRoute: appNav.revealChatRoute as (route: Route) => boolean,
    SettingsOperationPage: workspace.SettingsOperationPage as (props: { route: Route }) => { props: Record<string, unknown> },
  };
  fixture.tourRootOperation.set(operation);
  return { fixture, nav, storage, storageWrites, requests, suspend() { online = false; }, setWide(next: boolean) { wide = next; } };
}

describe('actual application Tour command and exact navigation closures', () => {
  it('actual Chat admission effect runs once, reconciles only a replacement token and never runs for null/hidden/stale authority', () => {
    const source = ts.createSourceFile('chat-dispatch-controller.ts', readFileSync(path.join(root, 'chat-dispatch-controller.ts'), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
    const controller = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'createChatDispatchController')!;
    const statements = [...controller.body!.statements];
    const index = statements.findIndex(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'admissionAttempted'));
    const text = statements.slice(index, index + 3).map(node => node.getText(source)).join('\n');
    expect(text).toContain('admission.reconcile()');
    let active = true, live = true, runs = 0, reconciles = 0, tick!: () => void;
    type Token = { current: () => boolean };
    let operation: Token | null = null;
    const first: Token = { current: () => live }, second: Token = { current: () => live };
    const replacements: Token[] = [];
    vm.runInNewContext(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2023 } }).outputText, {
      effect: (work: () => void) => { tick = work; work(); }, untracked: (work: () => void) => work(),
      operations: { operation: () => operation }, chat: { active: () => active }, lifecycle: () => 'active',
      deps: { handoff: undefined }, firstSend: undefined,
      admission: { replaceOperation: (token: Token) => replacements.push(token), run: () => { runs++; }, reconcile: () => { reconciles++; } },
    });
    expect([runs, reconciles]).toEqual([0, 0]); operation = first; tick(); tick(); expect([runs, reconciles]).toEqual([1, 0]);
    operation = null; tick(); active = false; operation = second; tick(); expect([runs, reconciles]).toEqual([1, 0]);
    active = true; live = false; tick(); expect(reconciles).toBe(0); live = true; tick(); tick(); expect([runs, reconciles]).toEqual([1, 1]);
    expect(replacements).toEqual([first, second]);
  });
  it('ordinary Voice opens the settings route with its captured directory, active lane and no Tour owner', () => {
    const f = application(); f.nav.push({ kind: 'settings-home', directory: '/actual/worktree' });
    f.fixture.settingsCallbacks.onOpen({ page: 'voice' });
    const route = f.nav.routes().at(-1)!;
    expect(route).toMatchObject({ kind: 'settings', route: { page: 'voice', directory: '/actual/worktree' } });
    expect(route.tourOwner).toBeUndefined();
    const page = f.fixture.SettingsOperationPage({ route });
    expect(page.props).toMatchObject({ page: 'voice', directory: '/actual/worktree', active: true });
    expect((page.props.operationToken as { current: () => boolean }).current()).toBe(true);
    f.nav.push({ kind: 'preview' });
    const covered = f.fixture.SettingsOperationPage({ route });
    expect(covered.props.active).toBe(false); expect(covered.props.operationToken).toBeNull();
    expect(f.requests).toEqual([]);
  });
  it('preserves the single runtime observer/notification root and mounts Tour routes without a second NavPage wrapper', () => {
    const appSource = ts.createSourceFile('application.tsx', readFileSync(path.join(root, 'application.tsx'), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
    const calls: string[] = [];
    const visit = (node: ts.Node) => { if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.push(node.expression.text); ts.forEachChild(node, visit); }; visit(appSource);
    expect(calls.filter(name => name === 'observeRuntime')).toHaveLength(1); expect(calls.filter(name => name === 'createNativeNotificationRoot')).toHaveLength(1);
    const tourSource = ts.createSourceFile('setup-tour-surface.tsx', readFileSync(path.join(root, 'setup-tour-surface.tsx'), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
    for (const name of ['SetupTourRoutePage', 'SetupTourDetailRoutePage']) {
      const component = tourSource.statements.find((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === name)!;
      expect(component.getText(tourSource)).not.toContain('<NavPage');
    }
  });
  it('module startup never opens a Tour; the real command uses tour.open and carries only the actual focus directory', async () => {
    const f = application(); expect(f.nav.routes().map(route => route.kind)).toEqual(['root']); expect(f.storageWrites).toEqual([]);
    f.nav.push({ kind: 'project-search', directory: '/actual/worktree' });
    const command = f.fixture.projectSearchCommands('/actual/worktree').find(command => command.id === 'setup-tour')!;
    expect(command.title).toBe('tour.open'); command.onSelect();
    for (let index = 0; index < 40 && f.nav.routes().at(-1)?.kind !== 'setup-tour'; index++) await Promise.resolve();
    expect(f.nav.routes().at(-1)?.owner?.directory).toBe('/actual/worktree'); expect(f.requests).toEqual([]);
  });
  it('wide windows toggle the left sidebar instead of pushing the phone session switcher', () => {
    const f = application(); f.nav.push({ kind: 'project-search', directory: '/actual/worktree' });
    expect(f.fixture.projectSearchCommands('/actual/worktree').map(command => command.id)).toContain('toggle-sidebar');
    f.setWide(true);
    const wideToggle = f.fixture.projectSearchCommands('/actual/worktree').find(command => command.id === 'toggle-sidebar')!;
    expect(wideToggle.title).toBe('commandPalette.item.toggleSidebar');
    wideToggle.onSelect();
    expect(f.nav.routes().map(route => route.kind)).toEqual(['root']);
    expect(f.fixture.leftSidebarHidden()).toBe(true);
    f.fixture.toggleWideSidebar();
    expect(f.fixture.leftSidebarHidden()).toBe(false);
  });
  it('opening a subagent in wide mode places it in the right side pane alongside the main chat, and toggling sidebar closes it', () => {
    const f = application(); f.setWide(true);
    const mainChat = { kind: 'chat', target: { kind: 'session', id: 'ses_main', title: 'Main', directory: '/actual/worktree' } };
    f.fixture.showChat(mainChat);
    const subTarget = { kind: 'session', id: 'ses_sub', title: 'Sub', directory: '/actual/worktree' };
    f.fixture.openChildChat(subTarget);
    expect(f.fixture.detailNav.routes()).toEqual([mainChat]);
    expect(f.fixture.sideNav.routes()).toHaveLength(1);
    const subRoute = f.fixture.sideNav.routes()[0];
    expect(subRoute).toMatchObject({ kind: 'chat', target: subTarget });
    // Both the main conversation and the right side pane stay active side-by-side.
    expect(f.fixture.isDisplayedRouteOnTop(mainChat)).toBe(true);
    expect(f.fixture.isDisplayedRouteOnTop(subRoute)).toBe(true);
    // Re-opening the same subagent does not duplicate or rebuild it.
    f.fixture.openChildChat(subTarget);
    expect(f.fixture.sideNav.routes()).toEqual([subRoute]);
    // A grandchild opened from inside the side pane stacks inside sideNav.
    const grandTarget = { kind: 'session', id: 'ses_grand', title: 'Grand', directory: '/actual/worktree' };
    f.fixture.openChildChat(grandTarget, { fromSide: true });
    expect(f.fixture.sideNav.routes()).toHaveLength(2);
    // Revealing the first subagent uncovers it in sideNav.
    f.nav.push({ kind: 'settings-home' });
    expect(f.fixture.revealChatRoute(subRoute)).toBe(true);
    expect(f.nav.routes().map(route => route.kind)).toEqual(['root']);
    expect(f.fixture.sideNav.routes()).toEqual([subRoute]);
    // Pressing the sidebar toggle closes the right side pane and restores the left session list.
    f.fixture.leftSidebarHidden.set(true);
    f.fixture.toggleWideSidebar();
    expect(f.fixture.sideNav.routes()).toEqual([]);
    expect(f.fixture.leftSidebarHidden()).toBe(false);
    // Phones keep the original push behavior on nav.
    const phone = application();
    phone.nav.push(mainChat);
    phone.fixture.openChildChat(subTarget);
    expect(phone.nav.routes().at(-1)).toMatchObject({ kind: 'chat', target: subTarget });
    expect(phone.fixture.sideNav.routes()).toEqual([]);
  });
  it('wide sidebar navigation opens assistant/scheduled/usage in the main detail pane and restores the matching phone tab on fold', () => {
    const f = application(); f.setWide(true);
    f.fixture.openWideMainTab('assistant-home');
    expect(f.fixture.detailNav.routes()).toEqual([{ kind: 'assistant-home' }]);
    expect(f.nav.routes().map(route => route.kind)).toEqual(['root']);
    f.fixture.openWideMainTab('scheduled-home');
    expect(f.fixture.detailNav.routes()).toEqual([{ kind: 'scheduled-home' }]);
    f.setWide(false);
    f.fixture.wideNavigation.migrate();
    expect(f.fixture.detailNav.routes()).toEqual([]);
    expect(f.nav.routes().map(route => route.kind)).toEqual(['root']);
    expect(f.fixture.appTab()).toBe(2);
  });
  it('a file opened from a conversation in the wide detail pane keeps that conversation as its source', () => {
    const f = application(); f.setWide(true);
    const chat = { kind: 'chat', target: { kind: 'session', id: 'ses_detail', title: 'Detail', directory: '/actual/worktree' } };
    f.fixture.showChat(chat);
    expect(f.nav.routes().map(route => route.kind)).toEqual(['root']);
    f.fixture.openResourceFile('src/a.ts', '/actual/worktree');
    expect(f.nav.routes().at(-1)).toMatchObject({ kind: 'resource-preview', directory: '/actual/worktree', sessionId: 'ses_detail' });
  });
  it('settings opened from a conversation in the wide detail pane inherit its directory', () => {
    const f = application(); f.setWide(true);
    f.fixture.showChat({ kind: 'chat', target: { kind: 'session', id: 'ses_detail', title: 'Detail', directory: '/actual/worktree' } });
    f.fixture.settingsCallbacks.onOpen({ page: 'providers' });
    expect(f.nav.routes().at(-1)).toMatchObject({ kind: 'settings', route: { page: 'providers', directory: '/actual/worktree' } });
  });
  it('revealing a conversation uncovers it in whichever stack holds it', () => {
    const wide = application(); wide.setWide(true);
    const parent = { kind: 'chat', target: { kind: 'session', id: 'ses_parent', title: 'P', directory: '/w' } }, child = { kind: 'chat', target: { kind: 'session', id: 'ses_child', title: 'C', directory: '/w' } };
    wide.fixture.detailNav.setRoutes([parent, child]); wide.nav.push({ kind: 'settings-home' });
    expect(wide.fixture.revealChatRoute(parent)).toBe(true);
    expect(wide.nav.routes().map(route => route.kind)).toEqual(['root']);
    expect(wide.fixture.detailNav.routes()).toEqual([parent]);
    const phone = application(), chat = { kind: 'chat', target: { kind: 'session', id: 'ses_phone', title: 'P', directory: '/w' } };
    phone.nav.push(chat); phone.nav.push({ kind: 'settings-home' });
    expect(phone.fixture.revealChatRoute(chat)).toBe(true);
    expect(phone.nav.routes().at(-1)).toBe(chat);
    expect(phone.fixture.revealChatRoute({ kind: 'chat', target: { kind: 'session', id: 'ses_gone', title: 'G', directory: '/w' } })).toBe(false);
  });
  it('closing one Tour removes only its own root/detail/settings identities, retaining unrelated routes', async () => {
    const f = application(); await f.fixture.openSetupTour('/one'); const first = f.nav.routes().at(-1)!.owner!;
    const unrelated = { kind: 'preview', title: 'Unrelated' }; f.nav.push(unrelated); await f.fixture.openSetupTour('/two'); const second = f.nav.routes().at(-1)!.owner!;
    f.nav.push({ kind: 'setup-tour-detail', owner: first }); f.nav.push({ kind: 'settings', tourOwner: first });
    f.fixture.closeTour(first);
    expect(f.nav.routes()).toContain(unrelated); expect(f.nav.routes().some(route => route.owner === second)).toBe(true); expect(f.nav.routes().some(route => route.owner === first || route.tourOwner === first)).toBe(false);
  });
  it('explicit reopen uses the retained controller/provider/step and Host progress saves contain no operation or credentials', async () => {
    const f = application(); await f.fixture.openSetupTour('/actual'); const owner = f.nav.routes().at(-1)!.owner!;
    owner.controller.activate(true); owner.controller.selectProvider('other'); owner.controller.move('plugins'); owner.controller.close();
    await f.fixture.openSetupTour('/actual'); expect(f.nav.routes().at(-1)?.owner).toBe(owner); expect(owner.controller.snapshot()).toMatchObject({ provider: 'other', step: 'plugins', closed: false });
    for (let index = 0; index < 20; index++) await Promise.resolve();
    const saved = JSON.parse(f.storage['yuri-nsh-setup-tour']); expect(saved['fixture-app']).toEqual({ step: 'plugins', dismissed: true });
    expect(JSON.stringify(saved)).not.toMatch(/lease|authorization|token|request|secret/); expect(f.requests).toEqual([]);
  });
  it('a stale foreground operation cannot open a route or infer a default project directory', async () => {
    const f = application(); f.suspend(); await f.fixture.openSetupTour(); expect(f.nav.routes().map(route => route.kind)).toEqual(['root']); expect(f.fixture.tourOwners.size).toBe(0);
  });
});
