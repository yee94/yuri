import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it } from 'vitest';
import * as protocol from './settings-protocol';
import * as model from './model';
import * as custom from '../web/shared/custom-provider-protocol';
import * as removal from './settings-provider-removal';
import { nativeLayoutDensity } from './native-density';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';

const root = path.dirname(fileURLToPath(import.meta.url));
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
type Node = { type: string | ((props: Record<string, any>) => Node); props: Record<string, any>; children: any[] };
// Inert native boundary; evaluate production JSX attributes lazily as NSH does.
function fixture(kind: 'git' | 'providers', options?: { desktop?: boolean }) {
  let observer: (() => void) | null = null;
  const pending = new Set<() => void>();
  function signal<T>(initial: T) {
    let value = initial; const subscribers = new Set<() => void>();
    return Object.assign(() => { if (observer) subscribers.add(observer); return value; }, { set(next: T) {
      if (Object.is(next, value)) return; value = next;
      for (const run of subscribers) if (!pending.has(run)) { pending.add(run); queueMicrotask(() => { pending.delete(run); run(); }); }
    } });
  }
  const effect = (work: () => void) => { const run = () => { const prior = observer; observer = run; try { work(); } finally { observer = prior; } }; run(); };
  const untracked = <T>(work: () => T) => { const prior = observer; observer = null; try { return work(); } finally { observer = prior; } };
  const active = signal(true), generation = signal(1), foreground = signal(true);
  const connection = signal({ id: 'synthetic', url: 'https://synthetic.invalid', authorizationID: 'synthetic' });
  let identities: model.Row[] = [], providers: model.Row[] = [], preferences: model.Row = {};
  const calls: Array<{ path: string; method: string; body: any }> = [];
  let respond: ((path: string, method: string, body: any) => Promise<unknown>) | null = null;
  const request = async (path: string, method = 'GET', body?: unknown): Promise<unknown> => {
    calls.push({ path, method, body });
    if (respond) { const result = await respond(path, method, body); if (result !== undefined) return result; }
    if (path === '/api/git/identities') {
      if (method === 'POST') { identities = [...identities, body as model.Row]; return body; }
      return identities;
    }
    if (path.startsWith('/api/git/identities/')) {
      const id = decodeURIComponent(path.split('/').at(-1)!);
      if (method === 'DELETE') { identities = identities.filter(row => row.id !== id); return { success: true }; }
      identities = identities.map(row => row.id === id ? body as model.Row : row); return body;
    }
    if (path === '/api/git/global-identity') return {};
    if (path === '/api/config/settings') { if (method === 'PUT') preferences = { ...preferences, ...body as object }; return preferences; }
    if (path.startsWith('/api/config/catalog/providers')) return { schemaVersion: 1, providers };
    if (path === '/api/config/providers/custom') { const b = body as any; providers = [...providers, { ...b.config, id: b.providerId || 'generated' }]; return { providerId: b.providerId || 'generated' }; }
    throw new Error('Unexpected synthetic route: ' + path);
  };
  const captureHostOperation = () => { const captured = generation(); return { generation: captured, scope: { hostID: 'synthetic', lease: String(captured) }, current: () => captured === generation() && foreground(), request }; };
  const modules: Record<string, unknown> = {
    './appearance': { nativeDensity: () => nativeLayoutDensity(), nativeAppearance: { current: () => null } },
    '../ui/src/lib/theme/themes': { getDefaultTheme },
    nsh: { signal, effect, untracked, cleanup() {}, Keyboard: { dismiss() {} }, colorScheme: () => 'light', token: () => 'synthetic-color', lifecycle: () => foreground() ? 'active' : 'inactive', platform: { os: options?.desktop ? 'macos' : 'ios', desktop: options?.desktop === true }, Scroll: 'Scroll', Text: 'Text', View: 'View' },
    'nsh/base': { Button: 'Button', Input: 'Input', Switch: 'Switch', AlertDialog: { show: async () => ({ action: 'delete' }) } },
    './confirm-dialog': { showNativeConfirm: async () => ({ action: 'delete' }) },
    './native-select': { NativeSelect: 'Select' }, './native-switch': { NativeSwitch: 'Switch' }, './native-sheet': { NativeSheet: 'Sheet' },
    './i18n': { t: (key: string) => key, effectiveLocale: () => 'en' }, './model': model, './settings-protocol': protocol,
    './state': { captureHostOperation, captureHostRequest: () => request, epoch: generation, app: { connection, runtimeScope: () => null } },
    './Icon': { Icon: 'Icon' },
    './navigation-actions': { navigationIconActionClass: () => '' }, './error-notice': { NativeToast: 'NativeToast' },
    './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
    './settings-github': { SettingsGitHub: 'GitHub' }, './settings-git-credentials': { SettingsGitCredentials: 'Credentials' },
    './settings-search-core': { createSettingsTargetNavigation: () => ({ onScroll() {}, reveal() {} }) },
    '../web/shared/custom-provider-protocol': custom, './settings-provider-removal': removal,
    './settings-integration': { SettingsIntegration: 'Integration' }, './settings-quota-credentials': { SettingsQuotaCredentials: 'Quota' },
    './settings-quota-credentials-core': { quotaCredentialProviderFor: () => null },
    './provider-logo': { NativeProviderLogo: 'NativeProviderLogo' },
    './chat-identity': { NativeModelLogo: 'NativeModelLogo' },
    '../ui/src/lib/opencode/blockedProviders': { isBlockedProviderId: () => false },
    './desktop-theme': {
      DESKTOP_BUTTON_ACTIVE_STYLE: {}, desktopButtonHoverStyle: () => ({}), desktopButtonStyle: () => ({}),
      desktopColorWithAlpha: (c: string) => c, desktopGlassActiveFill: () => 'transparent',
      desktopGlassDividerColor: () => 'transparent', desktopGlassHoverFill: () => 'transparent',
      desktopGlassInsetFill: () => 'transparent', desktopGlassSegmentThumbStyle: () => ({}),
      desktopGlassSegmentTrackStyle: () => ({}), desktopIconButtonHoverStyle: () => ({}),
      desktopIconButtonStyle: () => ({}), desktopPalette: () => ({ dark: false, foreground: '#000', mutedForeground: '#666', border: '#ccc', error: '#f00', success: '#0a0' }),
    },
  };
  function evaluate(filename: string): any {
    const output = ts.transpileModule(readFileSync(path.join(root, filename), 'utf8'), { fileName: filename,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
      transformers: { after: [context => source => {
        const visit: ts.Visitor = node => {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'jsx') {
            const args = node.arguments.map(arg => ts.visitNode(arg, visit) as ts.Expression);
            if (args[1] && ts.isObjectLiteralExpression(args[1])) args[1] = ts.factory.updateObjectLiteralExpression(args[1], args[1].properties.map(prop => ts.isPropertyAssignment(prop)
              ? ts.factory.createGetAccessorDeclaration(undefined, prop.name, [], undefined, ts.factory.createBlock([ts.factory.createReturnStatement(prop.initializer)])) : prop));
            return ts.factory.updateCallExpression(node, node.expression, node.typeArguments, args);
          }
          return ts.visitEachChild(node, visit, context);
        }; return ts.visitNode(source, visit) as ts.SourceFile;
      }] },
    }).outputText;
    const exports = {};
    vm.runInNewContext(output, { exports, jsx: (type: Node['type'], props: Node['props'], ...children: any[]) => ({ type, props: props || {}, children }), If: 'If', Each: 'Each', Fragment: 'Fragment', require: (id: string) => { if (!(id in modules)) throw new Error('Unexpected import ' + id); return modules[id]; } });
    return exports;
  }
  const loadKit = (mods: Record<string, unknown>) => {
    const nshMod = { batch: (fn: () => void) => fn(), computed: (fn: (prev?: unknown) => unknown) => { let v: unknown; return () => (v = fn(v)); }, host: { on: () => () => {} }, Storage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} }, ...(mods.nsh as object) };
    const kitMods: Record<string, unknown> = { nsh: nshMod, '../confirm-dialog': mods['./confirm-dialog'] ?? { showNativeConfirm: async () => ({ action: 'cancel' }) }, '../state': mods['./state'], '../settings-protocol': mods['./settings-protocol'], '../model': mods['./model'] ?? {}, '../runtime-scope': mods['./runtime-scope'] ?? {}, '../runtime': mods['./runtime'] ?? { observeRemoteEvents: () => () => {} } };
    const run = (rel: string) => {
      const out = ts.transpileModule(readFileSync(path.join(root, 'kit', rel), 'utf8'), { fileName: rel, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
      const exp: Record<string, unknown> = {};
      vm.runInNewContext(out, { exports: exp, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, require: (id: string) => { if (id in kitMods) return kitMods[id]; throw new Error('Unexpected kit dep: ' + id); } });
      return exp;
    };
    for (const name of ['store', 'scope', 'primitives', 'query', 'form']) kitMods[`./${name}`] = run(`${name}.ts`);
    return run('index.ts');
  };
  modules['./kit'] = loadKit(modules);
  modules['./appearance-colors'] = modules.nsh;
  modules['./glass-surface'] = { hasMacGlass: () => false };
  const controls = evaluate('settings-controls.tsx');
  for (const name of ['SettingsInput', 'SettingsChoice', 'SettingsToggle', 'SettingsGroup', 'SettingsFeedback', 'SettingsActionHeader', 'SettingsField', 'SettingsRow', 'SettingsSelect', 'SettingsTextInput', 'SettingsToggleRow']) controls[name] = name;
  controls.SettingsInputRow = (props: Node['props']) => ({ type: 'SettingsRow', props, children: [{ type: 'SettingsTextInput', props: Object.create(props, { accessibilityLabel: { get: () => props.accessibilityLabel ?? props.label } }), children: [] }] });
  controls.SettingsSelectRow = (props: Node['props']) => ({ type: 'SettingsRow', props, children: [{ type: 'SettingsSelect', props: Object.create(props, { label: { get: () => props.selectLabel ?? props.label } }), children: [] }] });
  modules['./settings-controls'] = controls;
  modules['./settings-git-fields'] = evaluate('settings-git-fields.tsx');
  const Page = evaluate(`settings-${kind}.tsx`)[kind === 'git' ? 'SettingsGit' : 'SettingsProviders'];
  const pages: Node[] = [], backs: string[] = [];
  const open = (route: model.Row = {}) => {
    const tree = Page({ ...route, get active() { return active(); }, onBack: () => backs.push('back'), onOpen() {} });
    if (kind === 'git' && tree.props.testID === 'settings-git-editor') {
      let wasOpen = tree.props.open;
      effect(() => {
        const open = tree.props.open;
        if (wasOpen && !open) tree.props.onClose();
        wasOpen = open;
      });
    }
    pages.push(tree);
    return tree;
  };
  function nodes(value: any): Node[] {
    if (Array.isArray(value)) return value.flatMap(nodes);
    if (!value || typeof value !== 'object' || !('props' in value)) return [];
    if (value.type === 'If' && !value.props.when) return nodes(value.props.else);
    if (value.type === 'Each') return value.props.of.flatMap((item: unknown, index: number) => nodes(value.children[0](() => item, () => index)));
    if (typeof value.type === 'function') return nodes(value.type(Object.create(value.props, { children: { value: value.children } })));
    return [value, ...nodes(value.props.actions), ...value.children.flatMap(nodes)];
  }
  const find = (tree: Node, id: string) => { const node = nodes(tree).find(item => item.props.testID === id); if (!node) throw new Error('Missing production control ' + id); return node; };
  return { open, active, generation, foreground, connection, calls, backs, find, nodes, setResponse: (next: typeof respond) => { respond = next; },
    setPreferences: (next: model.Row) => { preferences = next; },
    setIdentities: (next: model.Row[]) => { identities = next; }, setProviders: (next: model.Row[]) => { providers = next; },
    press: (tree: Node, id: string) => find(tree, id).props.onPress(), change: (tree: Node, id: string, value: unknown) => find(tree, id).props.onChange(value),
  };
}

it('ordinary Git creates one stable ID, clears irrelevant authentication metadata and notifies retained parent', async () => {
  const f = fixture('git'), parent = f.open(), editor = f.open({ create: true }); await flush();
  f.change(editor, 'settings-git-userName', ' Ada '); f.change(editor, 'settings-git-userEmail', ' ada@example.invalid ');
  f.change(editor, 'settings-git-sshKey', '/synthetic/key'); f.change(editor, 'settings-git-auth', 'token'); f.change(editor, 'settings-git-host', ' github.com ');
  f.press(editor, 'settings-git-color-error'); f.press(editor, 'settings-git-icon-house');
  f.press(editor, 'settings-git-save'); await flush();
  const writes = f.calls.filter(call => call.method === 'POST'); expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({ id: expect.stringMatching(/^profile-/), name: 'Ada', userName: 'Ada', userEmail: 'ada@example.invalid', host: 'github.com', sshKey: null, color: 'error', icon: 'house' });
  expect(f.backs).toHaveLength(1); expect(f.nodes(parent).some(node => node.children.includes('Ada'))).toBe(true);
  f.press(editor, 'settings-git-save'); await flush(); expect(f.calls.filter(call => call.method === 'POST')).toHaveLength(1);
});

it('Git preferences retain Host values and write independently of the default identity', async () => {
  const f = fixture('git');
  f.setPreferences({ defaultGitIdentityId: 'global', gitChangesViewMode: 'tree', gitmojiEnabled: true, filesViewShowGitignored: true });
  const page = f.open(); await flush();
  const group = f.nodes(page).find(node => node.props.label === 'settings.yuri.git.title')!;
  const view = f.nodes(group).find(node => node.type === 'SettingsSelect')!;
  expect(view.props.value).toBe('tree');
  view.props.onChange('flat');
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  group.props.actions.props.onPress(); await flush();
  expect(f.calls.filter(call => call.method === 'PUT')).toEqual([{
    path: '/api/config/settings', method: 'PUT', body: { gitChangesViewMode: 'flat', gitmojiEnabled: true, filesViewShowGitignored: true },
  }]);
  expect(f.nodes(page).find(node => node.type === 'SettingsSelect' && node.props.label === 'settings.gitIdentities.page.badge.default')?.props.value).toBe('global');
});

it('unknown Git create is reconciled by read only across lane replacement; stale pre-save reads cannot roll back ACK', async () => {
  const f = fixture('git'), editor = f.open({ create: true }); await flush();
  f.change(editor, 'settings-git-userName', 'Ada'); f.change(editor, 'settings-git-userEmail', 'ada@example.invalid');
  let saved: any;
  f.setResponse(async (_path, method, body) => { if (method === 'POST') { saved = body; throw new Error('Synthetic lost ACK'); } return []; });
  f.press(editor, 'settings-git-save'); await flush(); f.press(editor, 'settings-git-save'); await flush();
  expect(f.calls.filter(call => call.method === 'POST')).toHaveLength(1); expect(f.backs).toHaveLength(0);
  f.setResponse(null); f.setIdentities([saved]); f.generation.set(2); await flush();
  expect(f.calls.filter(call => call.method === 'POST')).toHaveLength(1); expect(f.backs).toHaveLength(1);
});

it('ordinary Git ignores Sheet dismissal while saving and only closes after adopting its write', async () => {
  const f = fixture('git'), editor = f.open({ create: true }); await flush();
  f.change(editor, 'settings-git-userName', 'Ada');
  f.change(editor, 'settings-git-userEmail', 'ada@example.invalid');
  let finish!: () => void;
  f.setResponse(async (_path, method, body) => {
    if (method !== 'POST') return undefined;
    await new Promise<void>(resolve => { finish = resolve; });
    return body;
  });
  f.press(editor, 'settings-git-save'); await flush();
  expect(editor.props.closeOnSwipe).toBe(false);
  expect(editor.props.closeOnEscape).toBe(false);
  expect(editor.props.closeOnBackdropPress).toBe(false);
  editor.props.onOpenChange({ open: false });
  f.press(editor, 'settings-git-cancel'); await flush();
  expect(editor.props.open).toBe(true);
  expect(f.backs).toHaveLength(0);
  finish(); await flush();
  expect(editor.props.open).toBe(false);
  expect(f.backs).toHaveLength(1);
  expect(f.calls.filter(call => call.method === 'POST')).toHaveLength(1);
});

it('Provider model sheet guards every native dismissal channel while save is pending', async () => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', name: 'Fixture', models: { coder: { name: 'Coder', capabilities: { toolcall: true, reasoning: true, input: { text: true, image: true } }, limit: { context: 32000, output: 4000 } } } }]);
  const page = f.open({ entity: 'fixture' }); await flush();
  f.press(page, 'settings-provider-edit-coder');
  let finish!: (value: unknown) => void; f.setResponse(async () => new Promise(resolve => { finish = resolve; }));
  f.press(page, 'settings-provider-model-save'); await flush();
  const sheet = f.find(page, 'settings-provider-model-sheet');
  expect(sheet.props.closeOnSwipe).toBe(false); expect(sheet.props.closeOnEscape).toBe(false); expect(sheet.props.closeOnBackdropPress).toBe(false);
  sheet.props.onOpenChange({ open: false }); expect(sheet.props.open).toBe(true);
  finish({}); await flush();
});

it('Provider model rows expose real catalog capabilities and bulk add preserves other providers', async () => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', name: 'Fixture', models: { coder: { name: 'Coder', capabilities: { toolcall: true, reasoning: true, input: { image: true } }, limit: { context: 32000, output: 4000 } } } }]);
  f.setPreferences({ hiddenModels: [{ providerID: 'fixture', modelID: 'coder' }, { providerID: 'other', modelID: 'keep' }] });
  const page = f.open({ entity: 'fixture' }); await flush();
  const pageNodes = f.nodes(page);
  const texts = pageNodes.flatMap(node => node.children).filter(value => typeof value === 'string').join('\n');
  for (const key of ['toolCalling', 'reasoning', 'imageInput']) {
    expect(pageNodes.some(node => node.props.accessibilityLabel === 'settings.providers.page.models.capability.' + key)).toBe(true);
  }
  expect(texts).toContain('32K'); expect(texts).toContain('4K');
  f.press(page, 'settings-provider-add-all'); await flush();
  expect(f.calls.find(call => call.method === 'PUT')?.body).toEqual({ hiddenModels: [{ providerID: 'other', modelID: 'keep' }] });
});

it('Provider create ACK publishes catalog revision and repeated Done never repeats POST', async () => {
  const f = fixture('providers'), parent = f.open(), page = f.open({ create: true }); await flush();
  f.change(page, 'settings-provider-name', 'Created'); f.change(page, 'settings-provider-url', 'https://provider.example.invalid/v1');
  f.press(page, 'settings-provider-add-model'); f.change(page, 'settings-provider-model-id', 'coder'); f.press(page, 'settings-provider-model-save'); await flush();
  f.press(page, 'settings-provider-save'); await flush();
  expect(f.nodes(parent).some(node => node.props.label === 'Created' || node.children.includes('Created'))).toBe(true);
  f.press(page, 'settings-provider-save'); await flush(); expect(f.calls.filter(call => call.path === '/api/config/providers/custom' && call.method === 'POST')).toHaveLength(1);
});

it('Git delete lost ACK resumes by GET absence without trying to reload the deleted editor or repeat DELETE', async () => {
  const f = fixture('git'); f.setIdentities([{ id: 'existing', userName: 'Ada', userEmail: 'ada@example.invalid' }]);
  const page = f.open({ entity: 'existing' }); await flush();
  f.setResponse(async (_path, method) => { if (method === 'DELETE') { f.setIdentities([]); throw new Error('Lost delete ACK'); } return []; });
  f.press(page, 'settings-git-delete'); await flush(); f.setResponse(null); f.generation.set(2); await flush();
  expect(f.backs).toHaveLength(1); expect(f.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
});

it('Provider unknown create adopts only its stable ID on restored GET, never replays POST', async () => {
  const f = fixture('providers'), page = f.open({ create: true }); await flush();
  f.change(page, 'settings-provider-name', 'Created'); f.change(page, 'settings-provider-url', 'https://provider.example.invalid/v1');
  f.press(page, 'settings-provider-add-model'); f.change(page, 'settings-provider-model-id', 'coder'); f.press(page, 'settings-provider-model-save'); await flush();
  let saved: any;
  f.setResponse(async (_path, method, body) => { if (method === 'POST') { saved = { ...body.config, id: body.providerId }; throw new Error('Lost create ACK'); } throw new Error('Read failed'); });
  f.press(page, 'settings-provider-save'); await flush(); f.setProviders([saved]); f.setResponse(null); f.generation.set(2); await flush();
  f.press(page, 'settings-provider-save'); await flush(); expect(f.backs).toHaveLength(1);
  expect(f.calls.filter(call => call.path === '/api/config/providers/custom' && call.method === 'POST')).toHaveLength(1);
});

it('Provider catalog model edits retain unknown submission; retry reads, never sends a second PUT', async () => {
  const f = fixture('providers'); const original = { id: 'fixture', name: 'Fixture', models: { coder: { name: 'Coder', capabilities: { toolcall: true, input: { text: true } } } } };
  f.setProviders([original]); const page = f.open({ entity: 'fixture' }); await flush();
  f.press(page, 'settings-provider-edit-coder'); f.change(page, 'settings-model-name', 'Edited');
  f.setResponse(async (_path, method) => { if (method === 'PUT') throw new Error('Lost model ACK'); throw new Error('Failed read'); });
  f.press(page, 'settings-provider-model-save'); await flush(); f.press(page, 'settings-provider-model-save'); await flush();
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
  f.setProviders([{ ...original, models: { coder: { ...original.models.coder, name: 'Edited' } } }]); f.setResponse(null); f.generation.set(2); await flush();
  expect(f.find(page, 'settings-provider-model-sheet').props.open).toBe(false);
});

it.each(['git', 'providers'] as const)('%s retained parent queues revision refresh behind an old read and refreshes again on returning to top', async kind => {
  const f = fixture(kind); let release!: (value: unknown) => void; let first = true;
  f.setResponse(async resource => {
    if (first && (resource === '/api/git/identities' || resource.startsWith('/api/config/catalog/providers'))) { first = false; return new Promise(resolve => { release = resolve; }); }
  });
  const parent = f.open(); await flush();
  if (kind === 'git') {
    const page = f.open({ create: true }); await flush(); f.change(page, 'settings-git-userName', 'Created'); f.change(page, 'settings-git-userEmail', 'ada@example.invalid'); f.press(page, 'settings-git-save');
  } else {
    const page = f.open({ create: true }); await flush(); f.change(page, 'settings-provider-name', 'Created'); f.change(page, 'settings-provider-url', 'https://provider.example.invalid/v1');
    f.press(page, 'settings-provider-add-model'); f.change(page, 'settings-provider-model-id', 'coder'); f.press(page, 'settings-provider-model-save'); await flush(); f.press(page, 'settings-provider-save');
  }
  await flush(); release(kind === 'git' ? [] : { schemaVersion: 1, providers: [] }); await flush();
  expect(f.nodes(parent).some(node => node.props.label === 'Created' || node.children.includes('Created'))).toBe(true);
  f.active.set(false); await flush(); const before = f.calls.length; f.active.set(true); await flush(); expect(f.calls.length).toBeGreaterThan(before);
});

it('unknown model visibility PUT retries only GET even when user requests the opposite action', async () => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', models: { coder: { name: 'Coder' } } }]);
  const page = f.open({ entity: 'fixture' }); await flush();
  f.setResponse(async (resource, method, body) => { if (resource === '/api/config/settings' && method === 'PUT') { f.setPreferences(body); throw new Error('Lost visibility ACK'); } });
  f.press(page, 'settings-provider-toggle-coder'); await flush(); f.press(page, 'settings-provider-add-all'); await flush();
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
});

it('acknowledged model edit waits for matching catalog, preserves the submission through stale reads and retries GET only', async () => {
  const f = fixture('providers'); const original = { id: 'fixture', models: { coder: { name: 'Coder', capabilities: { toolcall: true, input: { text: true } } } } };
  f.setProviders([original]); const page = f.open({ entity: 'fixture' }); await flush();
  f.press(page, 'settings-provider-edit-coder'); f.change(page, 'settings-model-name', 'Edited');
  f.setResponse(async (_resource, method) => method === 'PUT' ? { providerId: 'fixture', modelId: 'coder' } : undefined);
  f.press(page, 'settings-provider-model-save'); await flush(); expect(f.find(page, 'settings-provider-model-sheet').props.open).toBe(true);
  f.change(page, 'settings-model-name', 'Must not replace submission');
  expect(f.find(page, 'settings-model-name').props.value).toBe('Edited');
  f.setProviders([{ ...original, models: { coder: { ...original.models.coder, name: 'Edited' } } }]);
  f.press(page, 'settings-provider-model-save'); await flush(); expect(f.find(page, 'settings-provider-model-sheet').props.open).toBe(false);
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
});

it.each(['git', 'providers'] as const)('%s old production callbacks cannot dispatch after Host A → B → A', async kind => {
  const f = fixture(kind), page = f.open({ create: true }); await flush();
  const callback = f.find(page, kind === 'git' ? 'settings-git-save' : 'settings-provider-save').props.onPress;
  f.connection.set({ id: 'other', url: 'https://other.invalid', authorizationID: 'other' }); await flush();
  f.connection.set({ id: 'synthetic', url: 'https://synthetic.invalid', authorizationID: 'synthetic' }); f.generation.set(2); await flush();
  const count = f.calls.length; callback(); await flush(); expect(f.calls).toHaveLength(count); expect(f.backs).toHaveLength(0);
});

it('fifty model filter updates perform no network or model writes', async () => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', models: Object.fromEntries(Array.from({ length: 500 }, (_, index) => ['model-' + index, { name: 'Model ' + index, capabilities: { toolcall: true } }])) }]);
  const page = f.open({ entity: 'fixture' }); await flush(); const count = f.calls.length;
  for (let i = 0; i < 50; i++) { f.change(page, 'settings-provider-filter', 'model-' + i); f.nodes(page); }
  await flush(); expect(f.calls).toHaveLength(count);
});

it.each(['edit', 'delete'] as const)('ordinary Git %s ACK refreshes the already mounted parent list', async action => {
  const f = fixture('git'); f.setIdentities([{ id: 'existing', name: 'Before', userName: 'Ada', userEmail: 'ada@example.invalid', authType: 'ssh' }]);
  const parent = f.open(), page = f.open({ entity: 'existing' }); await flush();
  if (action === 'edit') { f.change(page, 'settings-git-name', 'After'); f.press(page, 'settings-git-save'); }
  else f.press(page, 'settings-git-delete');
  await flush(); const texts = f.nodes(parent).flatMap(node => node.children);
  expect(texts.includes('Before')).toBe(false); expect(texts.includes('After')).toBe(action === 'edit'); expect(f.backs).toHaveLength(1);
});

it.each([false, true])('Provider recovery only clears its in-memory key when the captured stable ID is found (matched=%s)', async matched => {
  const f = fixture('providers'), page = f.open({ create: true }); await flush();
  f.change(page, 'settings-provider-name', 'Created'); f.change(page, 'settings-provider-url', 'https://provider.example.invalid/v1');
  const key = () => f.nodes(page).find(node => node.props.accessibilityLabel === 'settings.voice.page.field.apiKey' || node.props.title === 'settings.voice.page.field.apiKey')!;
  key().props.onChange('synthetic-key'); f.press(page, 'settings-provider-add-model'); f.change(page, 'settings-provider-model-id', 'coder'); f.press(page, 'settings-provider-model-save'); await flush();
  let submitted: any;
  f.setResponse(async (_path, method, body) => { if (method === 'POST') { submitted = body; throw new Error('Lost ACK'); } });
  f.press(page, 'settings-provider-save'); await flush();
  expect(Object.keys(submitted).sort()).toEqual(['apiKey', 'config', 'directory', 'providerId']); expect(submitted.providerId).toMatch(/^custom-[a-z0-9-]+$/);
  f.setProviders([{ ...submitted.config, id: matched ? submitted.providerId : 'another-provider' }]); f.setResponse(null); f.generation.set(2); await flush();
  expect(key().props.value).toBe(matched ? '' : 'synthetic-key'); f.press(page, 'settings-provider-save'); await flush();
  expect(f.backs).toHaveLength(matched ? 1 : 0); expect(f.calls.filter(call => call.path === '/api/config/providers/custom' && call.method === 'POST')).toHaveLength(1);
});

it('model names longer than the Host limit are rejected locally with zero PUT and remain editable', async () => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', models: { coder: { name: 'Coder' } } }]);
  const page = f.open({ entity: 'fixture' }); await flush(); f.press(page, 'settings-provider-edit-coder');
  f.change(page, 'settings-model-name', 'x'.repeat(1025)); f.press(page, 'settings-provider-model-save'); await flush();
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  expect(f.find(page, 'settings-model-name').props.disabled).toBe(false);
  f.change(page, 'settings-model-name', 'Corrected'); expect(f.find(page, 'settings-model-name').props.value).toBe('Corrected');
});

it.each(['code', 'current-wire'] as const)('explicit model validation rejection (%s) releases only the rejected attempt and allows one corrected PUT', async shape => {
  const f = fixture('providers'); const original = { id: 'fixture', models: { coder: { name: 'Coder', capabilities: { toolcall: true, input: { text: true } } } } };
  f.setProviders([original]); const page = f.open({ entity: 'fixture' }); await flush(); f.press(page, 'settings-provider-edit-coder');
  f.change(page, 'settings-model-name', 'Rejected draft');
  f.setResponse(async (_resource, method) => { if (method === 'PUT') throw shape === 'code' ? Object.assign(new Error('INVALID_MODEL'), { status: 400, code: 'INVALID_MODEL' }) : Object.assign(new Error('HTTP 400: Unable to save provider model'), { status: 400 }); });
  f.press(page, 'settings-provider-model-save'); await flush();
  expect(f.find(page, 'settings-provider-model-sheet').props.open).toBe(true);
  expect(f.find(page, 'settings-model-name').props.value).toBe('Rejected draft'); expect(f.find(page, 'settings-model-name').props.disabled).toBe(false);
  f.change(page, 'settings-model-name', 'Corrected'); expect(f.find(page, 'settings-model-name').props.value).toBe('Corrected');
  f.setResponse(async (_resource, method, body) => {
    if (method !== 'PUT') return;
    expect(body.name).toBe('Corrected'); f.setProviders([{ ...original, models: { coder: { ...original.models.coder, name: body.name } } }]);
    return { providerId: 'fixture', modelId: 'coder' };
  });
  f.press(page, 'settings-provider-model-save'); await flush();
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(2); expect(f.find(page, 'settings-provider-model-sheet').props.open).toBe(false);
});

it.each(['generic-400', 'invalid-model-500', 'network'] as const)('model %s failures retain the unknown submission and retry only GET', async shape => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', models: { coder: { name: 'Coder' } } }]);
  const page = f.open({ entity: 'fixture' }); await flush(); f.press(page, 'settings-provider-edit-coder'); f.change(page, 'settings-model-name', 'Unknown draft');
  f.setResponse(async (_resource, method) => { if (method === 'PUT') throw shape === 'generic-400' ? Object.assign(new Error('Other rejection'), { status: 400 }) : shape === 'invalid-model-500' ? Object.assign(new Error('INVALID_MODEL'), { status: 500, code: 'INVALID_MODEL' }) : new Error('Network lost ACK'); });
  f.press(page, 'settings-provider-model-save'); await flush();
  expect(f.find(page, 'settings-model-name').props.disabled).toBe(true); f.change(page, 'settings-model-name', 'Must stay unknown');
  expect(f.find(page, 'settings-model-name').props.value).toBe('Unknown draft');
  f.press(page, 'settings-provider-model-save'); await flush(); expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
});

it('visibility preflight GET failure submits no PUT; explicit retry removes and adds through real settings PUTs', async () => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', models: { coder: { name: 'Coder' } } }]);
  f.setPreferences({ hiddenModels: [{ providerID: 'other', modelID: 'keep' }] });
  const page = f.open({ entity: 'fixture' }); await flush();
  f.setResponse(async (resource, method) => { if (resource === '/api/config/settings' && method === 'GET') throw Object.assign(new Error('HTTP 500: Failed to read settings'), { status: 500 }); });
  f.press(page, 'settings-provider-toggle-coder'); await flush();
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  expect(f.find(page, 'settings-provider-toggle-coder').children[0].children).toContain('−');
  f.setResponse(null); f.press(page, 'settings-provider-toggle-coder'); await flush();
  expect(f.find(page, 'settings-provider-toggle-coder').children[0].children).toContain('+');
  expect(f.calls.filter(call => call.method === 'PUT').map(call => call.body)).toEqual([{ hiddenModels: [{ providerID: 'other', modelID: 'keep' }, { providerID: 'fixture', modelID: 'coder' }] }]);
  f.press(page, 'settings-provider-toggle-coder'); await flush();
  expect(f.find(page, 'settings-provider-toggle-coder').children[0].children).toContain('−');
  expect(f.calls.filter(call => call.method === 'PUT').at(-1)?.body).toEqual({ hiddenModels: [{ providerID: 'other', modelID: 'keep' }] });
});

it.each(['visibility', 'model'] as const)('synthetic %s 409 with no committed value cannot certify a second PUT', async surface => {
  const f = fixture('providers'); f.setProviders([{ id: 'fixture', models: { coder: { name: 'Coder' } } }]);
  const page = f.open({ entity: 'fixture' }); await flush();
  if (surface === 'model') { f.press(page, 'settings-provider-edit-coder'); f.change(page, 'settings-model-name', 'Unconfirmed'); }
  f.setResponse(async (_resource, method) => { if (method === 'PUT') throw Object.assign(new Error(surface === 'model' ? 'HTTP 409: Fixture model conflict' : 'HTTP 409: Fixture visibility conflict'), { status: 409 }); });
  const action = surface === 'model' ? 'settings-provider-model-save' : 'settings-provider-toggle-coder';
  f.press(page, action); await flush(); const afterFailure = f.calls.length;
  f.press(page, action); await flush();
  expect(f.calls.filter(call => call.method === 'PUT')).toHaveLength(1);
  expect(f.calls.slice(afterFailure).every(call => call.method === 'GET')).toBe(true);
  if (surface === 'model') {
    expect(f.find(page, 'settings-model-name').props.disabled).toBe(true);
    expect(f.find(page, 'settings-model-name').props.value).toBe('Unconfirmed');
  } else expect(f.find(page, 'settings-provider-toggle-coder').children[0].children).toContain('−');
});

it('Desktop Providers view aligns with Electron: logo list, connection details card, collapsible auth, inline model toolbar and choices screen', async () => {
  const f = fixture('providers', { desktop: true });
  f.setProviders([
    {
      id: 'magpie-auto', name: 'Magpie Auto', integrationID: 'magpie-auto',
      models: {
        'glm-5.4': { name: 'GLM-5.4', capabilities: { toolcall: true, reasoning: true, input: { image: true } }, limit: { context: 400000, output: 128000 } },
        'hidden-m': { name: 'Hidden Model', capabilities: { toolcall: false }, limit: { context: 64000 } },
      },
    },
  ]);
  f.setPreferences({ hiddenModels: [{ providerID: 'magpie-auto', modelID: 'hidden-m' }] });
  f.setResponse(async (resource) => {
    if (resource.startsWith('/api/provider')) return { data: [{ id: 'magpie-auto', integrationID: 'magpie-auto' }] };
    if (resource.startsWith('/api/integration')) return {
      data: [
        { id: 'magpie-auto', name: 'Magpie Auto', connections: [], methods: [] },
        { id: 'anthropic', name: 'Anthropic', connections: [], methods: [{ type: 'key', label: 'API Key' }] },
        { id: 'openai', name: 'OpenAI', connections: [], methods: [{ type: 'oauth', label: 'OAuth' }] },
      ],
    };
    if (resource.startsWith('/api/config/providers/sources')) return {
      'magpie-auto': { origin: 'runtime', files: [], auth: { exists: false }, user: { exists: false }, project: { exists: false }, custom: { exists: false } },
    };
    return undefined;
  });

  // 1. Desktop sidebar list
  const list = f.open(); await flush();
  expect(f.find(list, 'settings-provider-add')).toBeTruthy();
  expect(f.find(list, 'settings-provider-search')).toBeTruthy();
  expect(f.find(list, 'settings-provider-custom-entry')).toBeTruthy();
  expect(f.find(list, 'settings-provider-item-magpie-auto')).toBeTruthy();
  expect(f.nodes(list).some(node => node.type === 'NativeProviderLogo' && node.props.providerID === 'magpie-auto')).toBe(true);

  // 2. Desktop provider detail: header logo + delete, connection details, collapsed auth until reconnect, inline model toolbar & single-line model rows
  const callsBeforeDetail = f.calls.length;
  const detail = f.open({ entity: 'magpie-auto' }); await flush();
  const detailCalls = f.calls.slice(callsBeforeDetail).map(c => c.path);
  expect(detailCalls.filter(p => p.startsWith('/api/config/providers/sources'))).toHaveLength(1);
  expect(detailCalls.filter(p => p.startsWith('/api/integration'))).toHaveLength(1);
  expect(f.find(detail, 'settings-provider-delete').props.disabled).toBe(true);
  expect(f.find(detail, 'settings-provider-filter')).toBeTruthy();
  expect(f.find(detail, 'settings-provider-add-all')).toBeTruthy();
  expect(f.find(detail, 'settings-provider-remove-all')).toBeTruthy();
  expect(f.nodes(detail).some(node => node.type === 'Integration')).toBe(false);
  f.press(detail, 'settings-provider-reconnect');
  expect(f.nodes(detail).some(node => node.type === 'Integration')).toBe(true);
  expect(f.nodes(detail).some(node => node.type === 'NativeModelLogo' && node.props.modelID === 'glm-5.4')).toBe(true);
  const detailNodes = f.nodes(detail);
  expect(detailNodes.some(node => node.props.accessibilityLabel === 'settings.providers.page.models.capability.toolCalling')).toBe(true);
  expect(detailNodes.some(node => node.props.accessibilityLabel === 'settings.providers.page.models.capability.reasoning')).toBe(true);
  expect(detailNodes.some(node => node.props.accessibilityLabel === 'settings.providers.page.models.capability.imageInput')).toBe(true);
  const detailTexts = detailNodes.flatMap(node => node.children).filter(v => typeof v === 'string').join('\n');
  expect(detailTexts).toContain('GLM-5.4');
  expect(detailTexts).toContain('400K');
  expect(detailTexts).toContain('128K');

  // 3. Desktop connect provider choices screen (__add__)
  const choices = f.open({ entity: '__add__' }); await flush();
  expect(f.find(choices, 'settings-provider-choice-custom')).toBeTruthy();
  expect(f.find(choices, 'settings-provider-choice-anthropic')).toBeTruthy();
  expect(f.find(choices, 'settings-provider-choice-openai')).toBeTruthy();
  f.press(choices, 'settings-provider-choice-anthropic');
  expect(f.nodes(choices).some(node => node.type === 'Integration' && node.props.integrationID === 'anthropic')).toBe(true);
});

it('Mobile Providers view renders header add button, pill search, logo list grouped by user/project, connect screen, and detail identity/connection details/cap', async () => {
  const f = fixture('providers');
  const manyModels: Record<string, model.Row> = {};
  for (let i = 0; i < 105; i++) manyModels[`m-${String(i).padStart(3, '0')}`] = { name: `Model ${i}` };
  f.setProviders([
    { id: 'deepseek', name: 'DeepSeek', models: { r1: { name: 'R1' }, v3: { name: 'V3' } } },
    { id: 'openai', name: 'OpenAI', models: manyModels },
  ]);
  f.setPreferences({ hiddenModels: [{ providerID: 'openai', modelID: 'm-000' }] });
  f.setResponse(async (resource) => {
    if (resource.startsWith('/api/provider')) return { data: [{ id: 'deepseek', integrationID: 'deepseek' }, { id: 'openai', integrationID: 'openai' }] };
    if (resource.startsWith('/api/integration')) return {
      data: [
        { id: 'mcp_linear', name: 'Linear MCP', connections: [], methods: [{ type: 'oauth', label: 'OAuth' }] },
        { id: 'openai', name: 'OpenAI', connections: [{ id: 'cred-openai', type: 'credential', method: 'oauth' }], methods: [{ type: 'oauth', label: 'OAuth' }] },
        { id: 'anthropic', name: 'Anthropic', connections: [], methods: [{ type: 'key', label: 'API Key' }] },
      ],
    };
    if (resource.startsWith('/api/config/providers/sources')) return {
      deepseek: { origin: 'config', files: [{ scope: 'user', path: '/u/opencode.json' }], auth: { exists: true, type: 'api' }, user: { exists: true }, project: { exists: false }, custom: { exists: false } },
      openai: { origin: 'config', files: [{ scope: 'project', path: '/p/opencode.json' }], auth: { exists: true, type: 'oauth' }, user: { exists: false }, project: { exists: true }, custom: { exists: false } },
    };
    return undefined;
  });

  // 1. Mobile list: header +, pill search + clear, custom entry, user/project groups, logos, auth subtitle & counts
  const list = f.open(); await flush();
  expect(f.find(list, 'settings-provider-add')).toBeTruthy();
  expect(f.find(list, 'settings-provider-search')).toBeTruthy();
  expect(f.find(list, 'settings-provider-custom-entry')).toBeTruthy();
  const listNodes = f.nodes(list);
  const groupLabels = listNodes.filter(node => node.type === 'SettingsGroup' && node.props.label).map(node => node.props.label);
  expect(groupLabels).toEqual([
    'settings.providers.sidebar.section.userProviders',
    'settings.providers.sidebar.section.projectProviders',
  ]);
  const deepseekItem = f.find(list, 'settings-provider-item-deepseek');
  expect(f.nodes(deepseekItem).some(node => node.type === 'NativeProviderLogo' && node.props.providerID === 'deepseek')).toBe(true);
  const deepseekTexts = f.nodes(deepseekItem).flatMap(node => node.children).filter(v => typeof v === 'string');
  expect(deepseekTexts).toContain('DeepSeek');
  expect(deepseekTexts).toContain('settings.providers.page.auth.apiKeyLabel');
  expect(deepseekTexts).toContain('2');

  // 2. Mobile connect screen (__add__): filters mcp_ and already-connected, opens inline integration and steps back
  const choices = f.open({ entity: '__add__' }); await flush();
  expect(f.find(choices, 'settings-provider-connect-search')).toBeTruthy();
  expect(f.find(choices, 'settings-provider-choice-custom')).toBeTruthy();
  expect(f.find(choices, 'settings-provider-choice-anthropic')).toBeTruthy();
  expect(f.nodes(choices).some(node => node.props.testID === 'settings-provider-choice-mcp_linear')).toBe(false);
  expect(f.nodes(choices).some(node => node.props.testID === 'settings-provider-choice-openai')).toBe(false);
  f.press(choices, 'settings-provider-choice-anthropic');
  expect(f.nodes(choices).some(node => node.type === 'Integration' && node.props.integrationID === 'anthropic')).toBe(true);
  f.press(choices, 'settings-provider-connect-back');
  expect(f.nodes(choices).some(node => node.type === 'Integration')).toBe(false);

  // 3. Mobile detail: identity header, connection details, hideEmptyAuthNotice, added-first order & 100-model cap
  const detail = f.open({ entity: 'openai' }); await flush();
  expect(f.find(detail, 'settings-provider-identity')).toBeTruthy();
  expect(f.nodes(f.find(detail, 'settings-provider-identity')).some(node => node.type === 'NativeProviderLogo' && node.props.providerID === 'openai')).toBe(true);
  const detailNodes = f.nodes(detail);
  const connectionGroup = detailNodes.find(node => node.type === 'SettingsGroup' && node.props.label === 'settings.providers.page.connectionDetails.title');
  expect(connectionGroup).toBeTruthy();
  const integrationNode = detailNodes.find(node => node.type === 'Integration');
  expect(integrationNode?.props.hideEmptyAuthNotice).toBe(true);
  expect(detailNodes.some(node => node.props.testID === 'settings-provider-delete-metadata-retry')).toBe(false);
  const editIDs = detailNodes.filter(node => typeof node.props.testID === 'string' && node.props.testID.startsWith('settings-provider-edit-')).map(node => node.props.testID);
  expect(editIDs).toHaveLength(100);
  expect(editIDs[0]).toBe('settings-provider-edit-m-001');
  expect(editIDs).not.toContain('settings-provider-edit-m-000');
  expect(detailNodes.some(node => node.type === 'NativeModelLogo' && node.props.modelID === 'm-001')).toBe(true);
  const detailTexts = detailNodes.flatMap(node => node.children).filter(v => typeof v === 'string').join('\n');
  expect(detailTexts).toContain('settings.providers.models.limit');
});
