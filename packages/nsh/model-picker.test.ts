import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as helpers from './chat-models-helpers';
import * as model from './model';
import { getProviderModelDisplayName } from '../ui/src/lib/modelDisplay';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';

const directory = path.dirname(fileURLToPath(import.meta.url));
const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); };
const flush = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); };

function chatModelsClosures(observations: string, ports: Record<string, unknown>) {
  ports = { resolveActiveHostRuntime: () => null, useDesktopWindowActions: () => null, desktopWindowAcceptsKeys: () => true, ...ports };
  const source = ts.createSourceFile('chat-models.tsx', readFileSync(path.join(directory, 'chat-models.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'ChatModels')!;
  const body = declaration.body!.statements.filter(node => {
    if (ts.isReturnStatement(node)) return false;
    if (!ts.isVariableStatement(node)) return true;
    return !node.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === 'content');
  }).map(node => node.getText(source)).join('\n');
  const output = ts.transpileModule(`function ChatModels(props) { ${body}; return { ${observations} }; }`, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: 'h' } }).outputText;
  return new Function(...Object.keys(ports), `${output}; return ChatModels;`)(...Object.values(ports));
}

function resolveDisplayNameFn() {
  const source = ts.createSourceFile('model-picker.tsx', readFileSync(path.join(directory, 'model-picker.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'resolveModelPickerDisplayName')!;
  const code = ts.transpileModule(declaration.getText(source).replace('export function', 'function'), { compilerOptions: { target: ts.ScriptTarget.ES2023 } }).outputText;
  return new Function('getProviderModelDisplayName', `${code}; return resolveModelPickerDisplayName;`)(getProviderModelDisplayName) as (
    selected: helpers.ModelRef,
    providers: readonly model.Row[],
    emptyLabel: string,
  ) => string;
}

describe('shared ModelPicker & ChatModels controlled mode', () => {
  it('distinguishes an explicit inherited model, an optional blank and a missing required value', () => {
    const empty = { providerID: '', modelID: '' };
    expect(helpers.modelSelectionIssue(empty, {})).toBeNull();
    expect(helpers.modelSelectionIssue(empty, { required: true })).toBe('required');
    expect(helpers.modelSelectionIssue(null, { required: true, inherited: true })).toBeNull();
    expect(helpers.modelSelectionIssue({ providerID: '', modelID: 'm' }, { required: true })).toBe('required');
  });

  it('only rejects removed selections against a complete provider catalog', () => {
    const selected = { providerID: 'p', modelID: 'm' };
    const providers = [{ id: 'p', models: { m: { id: 'm', hidden: true } } }];
    expect(helpers.modelSelectionIssue(selected, { providers })).toBeNull();
    expect(helpers.modelSelectionIssue({ ...selected, providerID: 'other' }, { providers })).toBe('unavailable');
    expect(helpers.modelSelectionIssue(selected, { providers: [] })).toBe('unavailable');
    for (const pending of [{ partial: true }, { providersReady: false }, { error: 'offline' }, { loading: true }]) {
      expect(helpers.modelSelectionIssue(selected, { providers: [], ...pending })).toBeNull();
    }
  });

  it('resolves human-readable display names from provider catalog with clean fallbacks', () => {
    const resolve = resolveDisplayNameFn();
    const providers: model.Row[] = [
      { id: 'magpie', name: 'Magpie Group', models: { 'deepseek-flash': { id: 'deepseek-flash', name: 'Auto Deepseek Flash' } } },
    ];
    expect(resolve({ providerID: '', modelID: '' }, providers, 'Not selected')).toBe('Not selected');
    expect(resolve({ providerID: 'magpie', modelID: 'deepseek-flash' }, providers, 'Not selected')).toBe('Auto Deepseek Flash');
    expect(resolve({ providerID: 'custom', modelID: 'my-model' }, providers, 'Not selected')).toBe('custom/my-model');
  });

  it('controlled mode loads preferences only when external providers are supplied, respects showVariants, supports clear, and skips Tab agent cycling', async () => {
    vi.useFakeTimers();
    try {
      const bindings = new Map<string, () => void>();
    const effects: Array<() => void> = [];
    const load = vi.fn(async () => {});
    const persistPreference = vi.fn(async () => {});
    const onSelect = vi.fn();
    const onDone = vi.fn();
    const providers: model.Row[] = [
      { id: 'openai', name: 'OpenAI', models: { 'gpt-6': { id: 'gpt-6', name: 'GPT-6', variants: { low: {}, high: {} } } } },
    ];
    const catalog = {
      load,
      dispose: () => {},
      preferences: signal<model.Row>({}),
      preferencesReady: () => true,
      providersReady: () => true,
      partial: () => false,
      persistPreference,
      agents: signal<model.Row[]>([]),
      providers: signal<model.Row[]>([]),
      busy: signal(false),
      error: signal(''),
    };
    const factory = chatModelsClosures(
      'selectModel, clearControlledModel, selectedModel, highlightedHasVariants',
      {
        ...model,
        ...helpers,
        scoreByFuzzyQuery,
        signal,
        computed: (work: () => unknown) => work,
        untracked: (work: () => unknown) => work(),
        effect: (work: () => void) => { effects.push(work); work(); },
        cleanup: () => {},
        t: (key: string) => key,
        effectiveLocale: () => 'en',
        app: { runtimeScope: () => null, connection: () => null },
        epoch: () => 1,
        platform: { os: 'macos', desktop: true },
        token: (name: string) => name,
        safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
        stableCatalogScope: () => undefined,
        catalogHydrationRevision: signal(0),
        createNewSessionCatalog: () => catalog,
        captureHostRequest: () => vi.fn(async () => ({})),
        captureHostOperation: () => ({ current: () => true, request: vi.fn(async () => ({})) }),
        openModelVariantMemory: () => ({ read: async () => ({}), save: async () => ({}) }),
        chatPressFeedback: () => {},
        keymap: {
          bind: (map: Record<string, () => void> | string, handler?: () => void) => {
            if (typeof map === 'string') { if (handler) bindings.set(map, handler); return () => bindings.delete(map); }
            for (const [k, fn] of Object.entries(map)) bindings.set(k, fn);
            return () => { for (const k of Object.keys(map)) bindings.delete(k); };
          },
        },
        View: 'View', Scroll: 'Scroll', Text: 'Text', Button: 'Button', If: 'If', Each: 'Each',
        NativeModelPickerHandle: 'Handle', NativeModelVariantHeader: 'VariantHeader', NativeModelVariants: 'Variants',
        NativeSheetSearch: 'Search', NativeNewSessionInputAX: 'InputAX', Icon: 'Icon', h: () => null,
      },
    );

    const selected = signal<helpers.ModelRef>({ providerID: 'openai', modelID: 'gpt-6' });
    const api = factory({
      controlled: {
        directory: '',
        selected,
        providers: () => providers,
        providersReady: () => true,
        onSelect,
        allowClear: true,
        showVariants: false,
      },
      embedded: true,
      active: () => true,
      onDone,
    });
    await flush();

    // Desktop warm-refresh defers background revalidation past popover entrance, then loads preferences only
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(180);
    await flush();
    expect(load).toHaveBeenCalledWith('preferences');
    expect(api.selectedModel()).toEqual({ providerID: 'openai', modelID: 'gpt-6' });
    // showVariants: false hides variant keyboard cycling
    expect(api.highlightedHasVariants()).toBe(false);
    // Controlled mode never binds Tab/Shift+Tab to session agent switching
    expect(bindings.has('tab')).toBe(false);
    expect(bindings.has('shift+tab')).toBe(false);
    expect(bindings.has('escape')).toBe(true);

    // Selecting a model omits variant when showVariants is false, records recent, and closes
    const entry: helpers.PickerModel = { providerID: 'openai', modelID: 'gpt-6', provider: providers[0]!, model: (providers[0]!.models as Record<string, model.Row>)['gpt-6']! };
    api.selectModel(entry, 'high');
    await flush();
    expect(onSelect).toHaveBeenCalledWith({ providerID: 'openai', modelID: 'gpt-6' });
    expect(persistPreference).toHaveBeenCalledWith('recent', { providerID: 'openai', modelID: 'gpt-6' }, expect.any(Function), expect.any(Function));
    expect(onDone).toHaveBeenCalledTimes(1);

    // Clearing calls onSelect with empty ref and closes
    api.clearControlledModel();
    expect(onSelect).toHaveBeenLastCalledWith({ providerID: '', modelID: '', variant: '' });
    expect(onDone).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('controlled mode preserves thinking variant selection by default', async () => {
    vi.useFakeTimers();
    try {
      const bindings = new Map<string, () => void>();
      const persistPreference = vi.fn(async () => {});
      const onSelect = vi.fn();
      const onDone = vi.fn();
      const providers: model.Row[] = [
        { id: 'openai', name: 'OpenAI', models: { 'gpt-6': { id: 'gpt-6', name: 'GPT-6', variants: { low: {}, high: {} } } } },
      ];
      const catalog = {
        load: vi.fn(async () => {}),
        dispose: () => {},
        preferences: signal<model.Row>({}),
        preferencesReady: () => true,
        providersReady: () => true,
        partial: () => false,
        persistPreference,
        agents: signal<model.Row[]>([]),
        providers: signal<model.Row[]>([]),
        busy: signal(false),
        error: signal(''),
      };
      const factory = chatModelsClosures(
        'selectModel, highlightedHasVariants',
        {
          ...model,
          ...helpers,
          scoreByFuzzyQuery,
          signal,
          computed: (work: () => unknown) => work,
          untracked: (work: () => unknown) => work(),
          effect: (work: () => void) => { work(); },
          cleanup: () => {},
          t: (key: string) => key,
          effectiveLocale: () => 'en',
          app: { runtimeScope: () => null, connection: () => null },
          epoch: () => 1,
          platform: { os: 'macos', desktop: true },
          token: (name: string) => name,
          safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
          stableCatalogScope: () => undefined,
          catalogHydrationRevision: signal(0),
          createNewSessionCatalog: () => catalog,
          captureHostRequest: () => vi.fn(async () => ({})),
          captureHostOperation: () => ({ current: () => true, request: vi.fn(async () => ({})) }),
          openModelVariantMemory: () => ({ read: async () => ({}), save: async () => ({}) }),
          chatPressFeedback: () => {},
          keymap: {
            bind: (map: Record<string, () => void> | string, handler?: () => void) => {
              if (typeof map === 'string') { if (handler) bindings.set(map, handler); return () => bindings.delete(map); }
              for (const [k, fn] of Object.entries(map)) bindings.set(k, fn);
              return () => { for (const k of Object.keys(map)) bindings.delete(k); };
            },
          },
          View: 'View', Scroll: 'Scroll', Text: 'Text', Button: 'Button', If: 'If', Each: 'Each',
          NativeModelPickerHandle: 'Handle', NativeModelVariantHeader: 'VariantHeader', NativeModelVariants: 'Variants',
          NativeSheetSearch: 'Search', NativeNewSessionInputAX: 'InputAX', Icon: 'Icon', h: () => null,
        },
      );

      const api = factory({
        controlled: {
          directory: '',
          selected: signal<helpers.ModelRef>({ providerID: 'openai', modelID: 'gpt-6', variant: 'low' }),
          providers: () => providers,
          providersReady: () => true,
          onSelect,
          allowClear: true,
        },
        embedded: true,
        active: () => true,
        onDone,
      });
      await flush();

      expect(api.highlightedHasVariants()).toBe(true);
      expect(bindings.has('left')).toBe(true);
      expect(bindings.has('right')).toBe(true);

      const entry: helpers.PickerModel = { providerID: 'openai', modelID: 'gpt-6', provider: providers[0]!, model: (providers[0]!.models as Record<string, model.Row>)['gpt-6']! };
      api.selectModel(entry, 'high');
      await flush();
      expect(onSelect).toHaveBeenCalledWith({ providerID: 'openai', modelID: 'gpt-6', variant: 'high' });
      expect(persistPreference).toHaveBeenCalledWith('recent', { providerID: 'openai', modelID: 'gpt-6', variant: 'high' }, expect.any(Function), expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it('all settings and editor model selectors delegate to the shared ModelPicker and keep thinking variants enabled except Summary AI', () => {
    for (const file of ['settings-defaults.tsx', 'settings-projects.tsx', 'settings-basics.tsx', 'features-model-picker.tsx']) {
      const content = readFileSync(path.join(directory, file), 'utf8');
      expect(content, file).toContain("from './model-picker'");
      expect(content, file).toContain('<ModelPicker');
      expect(content, `${file} must not disable showVariants globally`).not.toContain('showVariants={false}');
    }
    expect(readFileSync(path.join(directory, 'settings-defaults.tsx'), 'utf8')).toContain('showVariants={!isSummary}');
    const defaults = readFileSync(path.join(directory, 'settings-defaults.tsx'), 'utf8');
    expect(defaults).not.toContain('summary-ai.memory-model');
    const memorySettings = readFileSync(path.join(directory, 'settings-memory.tsx'), 'utf8');
    expect(memorySettings).toContain('id="memory.model"');
    expect(memorySettings).toContain('<SettingsMemoryModel');
    const memory = readFileSync(path.join(directory, 'settings-memory-model.tsx'), 'utf8');
    expect(memory).toContain('<ModelPicker');
    expect(memory).toContain('testID="settings-memory-model"');
    for (const file of ['usage-memory.tsx', 'usage-memory-console.tsx']) {
      expect(readFileSync(path.join(directory, file), 'utf8')).not.toMatch(/ModelPicker|memory-model-open/);
    }
    const pickerSource = readFileSync(path.join(directory, 'model-picker.tsx'), 'utf8');
    expect(pickerSource).toContain("from './chat-models'");
    expect(pickerSource).toContain('<ChatModels');
    expect(pickerSource).toContain('<Popover');
    expect(pickerSource).toContain('<NativeSheet');
    // Session and new-session composers render thinking intensity beside the model name aligned with Electron
    const desktopChatSource = readFileSync(path.join(directory, 'desktop-chat.tsx'), 'utf8');
    const desktopNewSessionSource = readFileSync(path.join(directory, 'desktop-new-session.tsx'), 'utf8');
    expect(desktopChatSource).toContain('testID="desktop-composer-model-variant"');
    expect(desktopChatSource).toContain("fontSize: 14, fontWeight: '400'");
    expect(desktopNewSessionSource).toContain('testID="desktop-new-session-model-variant"');
    expect(desktopNewSessionSource).toContain("fontSize: 14, fontWeight: '400'");
    // Desktop model picker renders floating model detail overlay and side thinking submenu (no secondary page on desktop)
    const chatModelsSource = readFileSync(path.join(directory, 'chat-models.tsx'), 'utf8');
    expect(chatModelsSource).toContain('testID="model-detail-tooltip"');
    expect(chatModelsSource).toContain('testID="model-detail-card"');
    expect(chatModelsSource).toContain('testID="model-detail-copy-id"');
    expect(chatModelsSource).toContain('testID="model-variant-submenu"');
    expect(chatModelsSource).toContain('testID="model-variant-submenu-card"');
    expect(chatModelsSource).toContain('desktopVariantMenu.set(');
  });
});
