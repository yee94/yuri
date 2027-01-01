import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import * as model from '../model';
import * as cron from '../features-cron';
import * as scheduleDate from '../features-schedule-date';
import * as botDefaults from '../features-bot-defaults';
import * as taskDefaults from '../task-editor-defaults';
import { createFeatureReceipt } from '../features-receipt';
import * as calendar from '../features-calendar';
import { modelSelectionIssue, pickerSheetHeight, rawModelVariants } from '../chat-models-helpers';
import { nativeLayoutDensity } from '../native-density';

type Row = Record<string, unknown>;
type Element = { type: string | ((props: Row) => Element); props: Row; children: unknown[] };
type Request = { path: string; method: string; body?: unknown };
function transpileComponent(file: string) {
  const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h' } }).outputText;
}
const nativeSwitchSource = transpileComponent('../native-switch.tsx');

function signal<T>(value: T) {
  const read = () => value;
  read.set = function (this: unknown, next: T) { if (this !== read) throw new Error('not a live signal'); value = next; };
  read.update = (work: (previous: T) => T) => read.set(work(value));
  return read;
}

/** Node-only callback/DTO fixture. Not an NSH renderer or gesture simulator. */
export function featureFixture(options: {
  bot?: Row; item?: Row;
  request?: (call: Request) => Promise<unknown>;
  refresh?: () => Promise<void>;
  onOpenHistory?: (identity: { projectId: string; taskId: string }) => void;
  creationContext?: taskDefaults.TaskEditorCreationContext;
  receipts?: Map<string, string>;
  appearance?: Row;
  active?: boolean;
  receiptReady?: Promise<void>;
  retireUISignals?: boolean;
  windowHeight?: number;
  safeArea?: { top: number; bottom: number };
} = {}) {
  const calls: Request[] = [], order: string[] = [], dialogs: Row[] = [], cleanups: (() => void)[] = [];
  let retired = false, retiredAccesses = 0;
  const ownedSignal = <T>(initial: T) => {
    const source = signal(initial);
    const assertLive = () => { if (retired) { retiredAccesses++; throw new Error('retired editor signal'); } };
    const read = () => { assertLive(); return source(); };
    read.set = function (this: unknown, next: T) { assertLive(); if (this !== read) throw new Error('not a live signal'); source.set(next); };
    return read;
  };
  let generation = 1, done = 0, answer = 'cancel';
  const receipts = options.receipts ?? new Map<string, string>();
  const app = {
    connection: signal({ id: 'fixture' }),
    projects: signal([{ id: 'project', path: '/first-project', name: 'First project' }]),
    bots: signal<Row[]>([]),
  };
  const providers = [{ id: 'provider', name: 'Provider', models: { model: { id: 'model', variants: { high: {} } } } }];
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const call = { path, method, body }; calls.push(call); order.push(method);
    if (options.request) return options.request(call);
    if (path.startsWith('/api/config/catalog/providers')) return { schemaVersion: 1, providers };
    if (path.startsWith('/api/agent')) return { data: [{ id: 'build', name: 'build' }] };
    if (path === '/api/config/settings' && method === 'GET') return { weekStartPreference: 'auto' };
    if (method === 'PATCH' || method === 'PUT' || method === 'POST') {
      if (path.startsWith('/api/yuri/assistants')) return { id: 'bot', revision: 2 };
      return { task: model.record(body).task, schedulerSynced: true };
    }
    if (method === 'DELETE') return { tasks: [] };
    throw new Error(`Unexpected fixture request: ${path}`);
  };
  const switchModule: { NativeSwitch?: (props: Row) => Element } = {};
  const h = (type: Element['type'], props: Row | null, ...children: unknown[]): Element => {
    // Evaluate the real wrapper so the callback/testID live on the inner iOS control.
    if (type === switchModule.NativeSwitch) {
      return type(children.length ? { ...props, children: children.length === 1 ? children[0] : children } : props ?? {});
    }
    return { type, props: props ?? {}, children };
  };
  const switchImports: Record<string, unknown> = {
    nsh: { platform: { os: 'ios' }, View: 'View', signal, token: (name: string) => name, nativeComponent: () => 'MobileSwitch', host: { params: { nativeSwitch: true } } },
    'nsh/base': { Switch: 'BaseSwitch' },
  };
  vm.runInNewContext(nativeSwitchSource, {
    exports: switchModule, h,
    require: (name: string) => { if (!(name in switchImports)) throw new Error(`Unmocked NativeSwitch import ${name}`); return switchImports[name]; },
  }, { filename: 'native-switch.tsx' });
  const controls = Object.fromEntries(['AlertDialog', 'Button', 'DatePicker', 'Input', 'NavPage', 'Select', 'TimeField'].map(name => [name, name]));
  const imports: Record<string, unknown> = {
    nsh: { cleanup: (callback: () => void) => cleanups.push(callback), effect: (run: () => void) => run(), lifecycle: () => 'active', locale: () => 'en', signal: ownedSignal, computed: (read: () => unknown) => read, safeArea: () => options.safeArea ?? { top: 0, bottom: 0 }, windowSize: () => ({ width: 390, height: options.windowHeight ?? 844 }), Text: 'Text', View: 'View', Scroll: 'Scroll' },
    'nsh/base': { ...controls, AlertDialog: { show: async (options: Row) => { dialogs.push(options); return { action: answer }; } } },
    './navigation-page': { NavPage: controls.NavPage },
    './confirm-dialog': { showNativeConfirm: async (options: Row) => { dialogs.push(options); return { action: answer }; } },
    './native-action-menu': {
      NativeActionMenuButton: 'NativeActionMenuButton',
      showNativeActionSheet: async (options: Row) => { dialogs.push(options); return { action: answer }; },
    },
    './desktop-theme': { DESKTOP_BUTTON_ACTIVE_STYLE: {}, desktopGlassPopoverStyle: () => ({}), desktopIconButtonHoverStyle: () => ({}), desktopIconButtonStyle: () => ({}) },
    './kit': {
      createActive: (_initial?: unknown, _cleanup?: boolean) => () => !retired,
      createConfirmAction: (cfg: { current: () => boolean; confirmActionId: string; onConfirm: (fn: () => void) => void; dialog: () => Row }) => {
        let busy = false;
        return {
          confirming: () => busy,
          run: async (fn: () => void) => {
            if (busy || !cfg.current()) return;
            busy = true;
            try {
              dialogs.push(cfg.dialog());
              if (cfg.current() && answer === cfg.confirmActionId) cfg.onConfirm(fn);
            } finally { busy = false; }
          },
        };
      },
      createForm: <T extends Record<string, unknown>>(initial: T) => {
        const fields = Object.fromEntries(Object.entries(initial).map(([k, v]) => [k, ownedSignal(v)]));
        return {
          values: fields,
          peek: () => Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, (s as () => unknown)()])),
          setField: (k: string, v: unknown) => (fields[k] as { set: (next: unknown) => void }).set(v),
          patch: (next: Record<string, unknown>) => { for (const [k, v] of Object.entries(next)) if (k in fields) (fields[k] as { set: (val: unknown) => void }).set(v); },
        };
      },
      createStore: <T extends Record<string, unknown>>(initial: T) => {
        const fields = Object.fromEntries(Object.entries(initial).map(([k, v]) => [k, ownedSignal(v)]));
        const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
          if (typeof keyOrPatch === 'string') (fields[keyOrPatch] as { set: (v: unknown) => void }).set(value);
          else for (const [k, v] of Object.entries(keyOrPatch)) if (k in fields) (fields[k] as { set: (val: unknown) => void }).set(v);
        };
        return [fields, set];
      },
    },
    './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
    './i18n': { t: (key: string) => key, language: () => 'en' },
    './model': model,
    './runtime': { request, native: async () => { throw new Error('No native date service in callback fixture'); }, query: (directory: string) => `directory=${encodeURIComponent(directory)}` },
    './state': { app, captureHostRequest: () => request, epoch: () => generation, refresh: async () => { order.push('refresh'); await options.refresh?.(); } },
    './native-select': { NativeSelect: 'Select' },
    './native-switch': switchModule,
    './native-date-picker': { NativeDatePicker: 'DatePicker' },
    './features-model-picker': { FeaturesModelPicker: 'FeaturesModelPicker' },
    './model-picker': { ModelPickerValidation: 'ModelPickerValidation' },
    './appearance': { nativeAppearance: { current: () => options.appearance ?? null }, nativeDensity: () => nativeLayoutDensity(typeof options.appearance?.padding === 'number' ? options.appearance.padding : 100) },
    './features-calendar': calendar,
    './chat-models-helpers': { modelSelectionIssue, pickerSheetHeight, rawModelVariants },
    './features-history': { FeaturesTaskHistory: 'FeaturesTaskHistory' },
    './native-sheet': { NativeSheet: 'NativeSheet' },
    './settings-controls': {
      SettingsActionRow: 'SettingsActionRow', SettingsConfirmButton: 'SettingsConfirmButton', SettingsField: 'SettingsField', SettingsGroup: 'SettingsGroup', SettingsRow: 'SettingsRow', SettingsSelect: 'SettingsSelect', SettingsTextInput: 'SettingsTextInput',
      SettingsCheckMark: 'SettingsCheckMark', SettingsErrorToast: 'SettingsErrorToast', SettingsFeedback: 'SettingsFeedback', SettingsToggleRow: 'SettingsToggleRow', SettingsValue: 'SettingsValue',
      settingsPageContent: () => nativeLayoutDensity().settings.page, settingsCanvasStyle: () => ({ backgroundColor: 'settings-canvas' }), settingsPalette: () => ({ canvas: 'settings-canvas' }), settingsPullToRefresh: (refresh: () => void) => refresh, settingsType: () => ({}),
    },
    './Icon': { Icon: 'Icon' },
    './navigation-actions': { navigationIconActionClass: () => '' },
    './features-receipt': { openFeatureReceipt: (host: string, identity: string) => {
      const key = `${host}:${identity}`, draft = signal(receipts.get(key) ?? '');
      return createFeatureReceipt({ ready: options.receiptReady ?? Promise.resolve(), draft: Object.assign(draft, { update: (work: (previous: string) => string) => draft.set(work(draft())) }), flush: async () => { receipts.set(key, draft()); }, close: async () => {}, status: () => 'ready', retry: async () => {} });
    } },
    './assistants-core': { admitAssistantMutation: async () => {} },
    './assistants-avatar': { AssistantAvatarPicker: 'AssistantAvatarPicker' },
    './schedules-state': {
      isScriptTask: (item: Row) => model.record(model.record(item.task).execution).kind === 'script',
      noteScheduledCatalogWrite: () => order.push('invalidate'),
      taskPaths: ({ projectId, taskId }: { projectId: string; taskId: string }) => {
        const base = projectId ? `/api/projects/${encodeURIComponent(projectId)}` : '/api/yuri';
        const collection = `${base}/scheduled-tasks`, entry = `${collection}/${encodeURIComponent(taskId)}`, scope = projectId ? '' : '?projectId=';
        return { collection, one: `${entry}${scope}`, run: `${entry}/run${scope}` };
      },
    },
    './schedules-script': { newScriptTemplate: () => 'return 1;' },
    './schedules-script-ui': { ScheduleAssistantRequest: 'ScheduleAssistantRequest', ScheduleCode: 'ScheduleCode', ScheduleDependencyWarning: 'ScheduleDependencyWarning', ScheduleDryRun: 'ScheduleDryRun' },
    './features-cron': cron,
    './features-schedule-date': scheduleDate,
    './features-bot-defaults': botDefaults,
    './task-editor-defaults': taskDefaults,
  };
  const exports: Record<string, (props: Row) => Element> = {};
  vm.runInNewContext(transpileComponent('../features.tsx'), {
    exports, require: (name: string) => { if (!(name in imports)) throw new Error(`Unmocked import ${name}`); return imports[name]; },
    h, React: { Fragment: 'Fragment' }, If: 'If', Each: 'Each', Date, Intl, Set, Object, String, Promise, Error,
  }, { filename: 'features.tsx' });
  const element = (kind: 'bot' | 'task') => {
    const page = exports[kind === 'bot' ? 'BotEditor' : 'TaskEditor']({
      bot: options.bot, item: options.item, active: options.active, onDone: () => { done++; }, syncPendingDescription: 'SYNC_PENDING', onOpenHistory: options.onOpenHistory, creationContext: options.creationContext,
    });
    const header = page.props.headerRight as Element;
    // Legacy callback tests press the primary header action. The real toolbar is
    // retained, and header() below reaches the exact production overflow button.
    if (header.type === 'View') header.props.onPress = find(header, node => node.props.testID === 'features-task-save').props.onPress;
    return page;
  };
  const nodes = (element: unknown): Element[] => {
    if (!element || typeof element !== 'object' || !('type' in element)) return [];
    const node = element as Element;
    return [node, ...node.children.flat(Infinity).flatMap(nodes)];
  };
  const find = (root: Element, predicate: (node: Element) => boolean) => {
    const node = nodes(root).find(predicate);
    if (!node) throw new Error('Missing fixture element');
    return node;
  };
  return {
    app, calls, order, dialogs, element, nodes, find, providers, receipts,
    header: (root: Element, testID: string) => find(root.props.headerRight, node => node.props.testID === testID),
    setAnswer: (next: string) => { answer = next; },
    changeHost: () => { generation++; },
    unmount: () => { cleanups.forEach(cleanup => cleanup()); if (options.retireUISignals) retired = true; },
    retiredAccesses: () => retiredAccesses,
    done: () => done,
    catalog: (root: Element) => find(root, node => typeof node.type === 'function' && node.type.name === 'CatalogFields').props.catalog as {
      load: (directory: string | null) => Promise<void>;
      providers: () => Row[]; agents: () => Row[]; error: () => string;
      loading: () => boolean; partial: () => boolean;
    },
    state: (root: Element) => find(root, node => typeof node.type === 'function' && node.type.name === 'Feedback').props.state as {
      committed: () => boolean; uncertain: () => boolean; busy: () => boolean; error: () => string; notice: () => string;
      finish: () => Promise<void>; perform: (work: () => Promise<void>, allowCommitted?: boolean) => Promise<void>;
    },
  };
}

export const bot = { id: 'bot', revision: 1, name: 'Bot', defaultPrompt: 'Prompt', workspacePath: null, managedWorkspacePath: '/managed', effectiveWorkspacePath: '/wrong-effective', providerID: 'provider', modelID: 'model', agent: 'do-not-clear', mode: 'continuous', variant: 'high' };
export const item = { projectId: 'project', task: { id: 'task', name: 'Task', enabled: true, schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' }, execution: { kind: 'script', source: 'return 1;' } } };
export const settle = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
