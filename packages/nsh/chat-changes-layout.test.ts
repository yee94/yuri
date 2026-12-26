import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import * as layout from './chat-changes-layout';
import * as model from './chat-changes-model';
import { createChangesDraft } from './chat-changes-generation';

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type Owner = { reader: model.ChangesReader; state: model.ChangesReader['state']; snapshot: () => model.ChangesSnapshot | null; draft: ReturnType<typeof createChangesDraft> };
type DocumentProps = { diff: model.HistoricalChange; wrap: boolean; layout: 'unified' | 'split'; current: () => boolean; targetLine?: number; onReady: (...args: unknown[]) => void; onError: () => void };
const settle = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };

/** Full production Changes JSX; native primitives are observation boundaries, not a renderer. */
function fixture(owner?: Owner, initialWidth = 402, os = 'macos', keyboardHeight = 0) {
  let width = initialWidth;
  let composerDirectory: string | undefined;
  const cleanups: Array<() => void> = [], documents: model.HistoricalChange[] = [];
  const signal = <T>(initial: T | string) => {
    let value = initial;
    if (initial === null && composerDirectory) { value = composerDirectory; composerDirectory = undefined; }
    return Object.assign(() => value, { set: (next: T) => { value = next; } });
  };
  const h = (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({ type, props: props ?? {}, children });
  const createStore = <T extends Record<string, unknown>>(initial: T) => {
    const entries = Object.fromEntries(Object.keys(initial).map(key => [key, signal(initial[key])])) as Record<string, ReturnType<typeof signal>>;
    const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
      if (typeof keyOrPatch === 'string') entries[keyOrPatch]?.set(value);
      else for (const [k, v] of Object.entries(keyOrPatch)) entries[k]?.set(v);
    };
    return [entries, set];
  };
  const createActive = (active?: () => boolean) => { const alive = signal(true); cleanups.push(() => alive.set(false)); return () => alive() && (active ? active() : true); };
  const imports: Record<string, unknown> = {
    './kit': { createActive, createStore },
    './wide-layout': { paneSize: () => ({ width, height: 874 }) },
    nsh: { cleanup: (work: () => void) => cleanups.push(work), signal, computed: (read: () => unknown) => read, effect: (work: () => void) => work(), untracked: (work: () => unknown) => work(),
      windowSize: () => ({ width, height: 874 }), safeArea: () => ({ top: 59, bottom: 34, left: 0, right: 0 }), keyboardFrame: () => ({ height: keyboardHeight }),
      lifecycle: () => 'active', platform: { os }, host: { on: () => () => {} }, Keyboard: { dismiss: () => {} }, Clipboard: { writeText: vi.fn(async () => {}) },
      Storage: { getItem: async () => null, setItem: async () => {} }, View: 'View', Text: 'Text', Scroll: 'Scroll', List: 'List', Overlay: 'Overlay', Image: 'Image' },
    'nsh/base': { Button: 'Button', DiffView: 'DiffView' }, './native-sheet': { NativeSheet: 'Sheet' },
    './appearance-colors': { token: (name: string) => `var(--${name})` },
    './error-notice': { NativeToast: 'NativeToast' },
    '../ui/src/components/chat/changedFiles': { extractGitChangedFiles: () => [], summarizeGitChangedFiles: () => ({ count: 1, insertions: 1, deletions: 1 }) },
    '../ui/src/components/chat/lib/turns/workspaceTurnChanges': {},
    './chat-haptics': { chatPressFeedback: () => {} }, './file-type-icon': { NativeFileTypeIcon: 'NativeFileTypeIcon' },
    './mobile-press-motion': { mobilePressClass: () => '' },
    './navigation-actions': { navigationIconActionClass: () => 'size-10 bg-secondary shrink-0 items-center justify-center rounded-full p-0 active:bg-accent disabled:opacity-40' },
    './file-preview-unavailable': { NativeFilePreviewUnavailable: 'NativeFilePreviewUnavailable' },
    './i18n': { t: (key: string) => key }, './Icon': { Icon: 'Icon' }, './state': { epoch: () => 1 },
    './appearance': { nativeChatTextStyle: () => ({ fontFamily: 'monospace', fontSize: 13 }) },
    './desktop-git-workspace': {}, './chat-changes-model': model, './chat-changes-layout': layout,
    './chat-changes-owner': {
      workspaceChangesDirectories: (directory: string) => [directory],
      createWorkspaceChangesOwners: (source: { directory: string }) => {
        if (!owner) throw new Error('Missing test owner');
        return { directories: [source.directory], requestedDirectory: source.directory, initialDirectory: source.directory, owners: new Map([[source.directory, owner]]) };
      },
    },
    './chat-changes-workspace': { NativeWorkspaceChanges: 'Workspace' }, '../ui/src/lib/toolHelpers': { isImageFile: () => false },
  };
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-changes.tsx');
  const javascript = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' } }).outputText;
  const exports: { NativeChangesSheet?: (props: Record<string, unknown>) => Element; NativeComposerChanges?: (props: Record<string, unknown>) => Element; document?: (props: DocumentProps) => Element } = {};
  vm.runInNewContext(javascript + '\nexports.document = NativeDiffDocument;', { exports, require: (name: string) => { if (!(name in imports)) throw new Error('Unbound Changes fixture import: ' + name); return imports[name]; }, h, Fragment: 'Fragment', If: 'If', Each: 'Each', setTimeout, clearTimeout }, { filename: file });
  const nodes = (value: unknown): Element[] => {
    if (Array.isArray(value)) return value.flatMap(nodes);
    if (!value || typeof value !== 'object' || !('type' in value)) return [];
    const node = value as Element;
    if (node.type === 'If') return nodes(node.props.when ? node.children : node.props.else);
    if (node.type === 'Each') return (node.props.of as unknown[]).flatMap(value => node.children.flatMap(child => typeof child === 'function' ? nodes(child(() => value)) : nodes(child)));
    if (typeof node.type === 'function') {
      if (node.type.name === 'NativeDiffDocument') documents.push(node.props.diff as model.HistoricalChange);
      return nodes(node.type(node.props));
    }
    return [node, ...node.children.flatMap(nodes)];
  };
  return { documents, width: (next: number) => { width = next; }, nodes,
    document: (props: DocumentProps) => exports.document!(props),
    sheet: (preference: layout.NativeDiffLayoutPreference | null | undefined, preview?: (path: string, line?: number) => void) => {
      if (!owner) throw new Error('Missing test owner');
      return exports.NativeChangesSheet!({ source: owner.reader.source, owner, open: true, active: true, onClose: () => {}, onOpenPreview: preview, diffLayoutPreference: preference });
    },
    render: (entry: 'sheet' | 'composer', preference: layout.NativeDiffLayoutPreference | null | undefined) => {
      if (!owner) throw new Error('Missing test owner');
      const root = entry === 'sheet' ? exports.NativeChangesSheet!({ source: owner.reader.source, owner, open: true, active: true, onClose: () => {}, diffLayoutPreference: preference }) : exports.NativeComposerChanges!({ directory: owner.reader.source.directory, active: true, diffLayoutPreference: preference });
      if (entry === 'composer') {
        // Seed the already open directory so Composer passes its selected reader to the Sheet;
        // opening/closing gestures remain covered by the main-owned engine suite.
        composerDirectory = owner.reader.source.directory;
      }
      const diff = nodes(root).find(node => node.type === 'DiffView'); if (!diff) throw new Error('Missing production DiffView'); return diff;
    },
    dispose: () => cleanups.reverse().forEach(work => work()),
  };
}

test.each(['ios', 'android'])('Changes gives the %s Sheet ownership of height and background', os => {
  const reader = model.createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [] }, async () => undefined);
  const owner = { reader, state: reader.state, snapshot: () => null, draft: createChangesDraft() };
  const f = fixture(owner, 402, os, 220);
  try {
    const nodes = f.nodes(f.sheet('inline'));
    const sheet = nodes.find(node => node.type === 'Sheet')!;
    expect(sheet.props.detents).toEqual([1]);
    expect(sheet.props.popupStyle).toBeUndefined();
    expect(sheet.props.popupClass).toContain('bg-background');
    expect(sheet.props.closeOnSwipe).toBe(true);
    const content = nodes.find(node => node.props.testID === 'native-changes-sheet')!;
    expect(content.props.class).toBe('flex-1');
  } finally { f.dispose(); }
});

test('single-file diff has one header row for back, preview, wrap, layout and close', async () => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-changes.tsx'), 'utf8');
  const previewPress = source.slice(source.indexOf('testID="changes-open-preview"'), source.indexOf('testID="changes-wrap"'));
  expect(previewPress).toContain('props.onOpenPreview?.(state().path)');
  expect(previewPress).not.toContain('first()');
  expect(source).toContain("diffLayoutOverride = layout() === 'split' ? 'unified' : 'split'");
  const reader = model.createChangesReader({ kind: 'workspace', directory: '/fixture' }, async requestPath => (
    requestPath.startsWith('/api/git/status?') ? { isClean: false, files: [{ path: 'src/a.ts', index: 'M', working_dir: 'M' }] } : { original: 'old', modified: 'new' }
  ));
  await reader.refresh(); await reader.select('src/a.ts');
  const f = fixture({ reader, state: reader.state, snapshot: () => reader.state().snapshot, draft: createChangesDraft() }, 402);
  try {
    const buttons = (root: Element) => f.nodes(root).filter(node => node.type === 'Button');
    const ids = (root: Element) => buttons(root).map(node => node.props.testID);
    const open = f.sheet('inline', () => {});
    const headers = f.nodes(open).filter(node => node.props.testID === 'changes-header');
    expect(headers).toHaveLength(1);
    expect(headers[0].props.class).toContain('flex-row');
    expect(ids(headers[0])).toEqual(['changes-back', 'changes-open-preview', 'changes-wrap', 'changes-layout', 'changes-close']);
    expect(f.nodes(headers[0]).filter(node => node.type === 'Text').map(node => node.children.join(''))).toEqual(['a.ts', 'src · chat.pendingChanges.changedInWorkspace']);
    expect(ids(open)).not.toContain('changes-diff-refresh');
    expect(ids(open)).not.toContain('changes-first-change');
    expect(ids(open)).not.toContain('changes-copy-diff');
    expect(buttons(open).filter(node => ['changes-open-preview', 'changes-wrap', 'changes-layout'].includes(String(node.props.testID))).map(node => (node.children[0] as Element).props.name)).toEqual(['eye', 'text-wrap', 'layout-column']);
    expect(buttons(open).every(node => !['changes-open-preview', 'changes-wrap', 'changes-layout'].includes(String(node.props.testID)) || node.children.every(child => !!child && typeof child === 'object' && 'type' in child && child.type === 'Icon'))).toBe(true);
    const diff = f.nodes(open).find(node => node.type === 'DiffView')!;
    expect(diff.props.layout).toBe('unified');
    const back = buttons(headers[0]).find(node => node.props.testID === 'changes-back')!;
    (back.props.onPress as () => void)();
    const listHeaders = f.nodes(f.sheet('inline', () => {})).filter(node => node.props.testID === 'changes-header');
    expect(listHeaders).toHaveLength(1);
    expect(ids(listHeaders[0])).toEqual(['changes-close']);
  } finally { f.dispose(); }
});

test('canonical validation preserves unknown/invalid authority instead of manufacturing a saved default', () => {
  for (const value of ['inline', 'side-by-side', 'dynamic']) expect(layout.nativeDiffLayoutPreference(value)).toBe(value);
  for (const value of [undefined, null, '', 'split', 'unified', 'INLINE', true, {}, 0]) {
    expect(layout.nativeDiffLayoutPreference(value)).toBeNull(); expect(layout.nativeDiffLayout(value, 1600, false)).toBe('unified');
  }
});

test.each(['unified', 'split'] as const)('production NativeDiffDocument renders the layout its caller resolved (%s)', mode => {
  const f = fixture(), diff = { path: 'a.ts', before: 'old', after: 'new' };
  try {
    const view = f.document({ diff, wrap: false, layout: mode, current: () => true, onReady: () => {}, onError: () => {} });
    expect(view.props.layout).toBe(mode); expect(view.props.oldValue).toBe(diff.before); expect(view.props.newValue).toBe(diff.after);
    expect(view.props.lineNumbers).toBe(true); expect(view.props.contextLines).toBe(3); expect(view.props.inline).toBe('word');
  } finally { f.dispose(); }
});

test.each(['sheet', 'composer'] as const)('public %s forwards layout preference without changing workspace reader, draft or large diff references', async entry => {
  const requests: string[] = [], before = Array.from({ length: 2000 }, (_, index) => `old ${index}`).join('\n'), after = before.replace('old 1000', 'new 1000');
  const reader = model.createChangesReader({ kind: 'workspace', directory: '/fixture' }, async path => {
    requests.push(path); return path.startsWith('/api/git/status?') ? { isClean: false, files: [{ path: 'a.ts', index: 'M', working_dir: 'M' }] } : { original: before, modified: after };
  });
  await reader.refresh(); await reader.select('a.ts');
  const diff = reader.state().diff, snapshot = reader.state().snapshot, draft = createChangesDraft(); draft.replace('retain commit draft', ['retain highlight']);
  const owner = { reader, state: reader.state, snapshot: () => reader.state().snapshot, draft }, f = fixture(owner, 1100);
  try {
    for (const [preference, expected] of [['side-by-side', 'split'], ['inline', 'unified'], ['dynamic', 'split'], [null, 'unified']] as const) {
      expect(f.render(entry, preference).props.layout).toBe(expected);
      expect(reader.state().diff).toBe(diff); expect(reader.state().snapshot).toBe(snapshot); expect(owner.draft.state()).toEqual({ message: 'retain commit draft', highlights: ['retain highlight'] });
    }
    f.width(1099); expect(f.render(entry, 'dynamic').props.layout).toBe('unified');
    expect(f.documents.every(value => value === diff)).toBe(true); expect(requests).toHaveLength(2);
  } finally { f.dispose(); }
});

test('dynamic new-file rule uses workspace status or owned historical metadata/patch, never an empty-before heuristic or current Git for history', async () => {
  const files = [{ path: 'a.ts', index: '?', working_dir: '?' }], snapshot = { isClean: false, files };
  expect(layout.nativeDiffIsNew({ kind: 'workspace', directory: '/fixture' }, snapshot, 'a.ts', null)).toBe(true);
  const source: model.ChangesSource = { kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'a.ts', status: 'added', before: '', after: 'historical' }] };
  const reader = model.createChangesReader(source, async () => { throw new Error('History must not read current Git'); }); await reader.select('a.ts');
  const f = fixture({ reader, state: reader.state, snapshot: () => snapshot, draft: createChangesDraft() }, 1600);
  try { expect(f.render('sheet', 'dynamic').props.layout).toBe('unified'); expect(f.render('sheet', 'side-by-side').props.layout).toBe('split'); } finally { f.dispose(); }
  source.files = [{ path: 'a.ts', before: '', after: 'existing empty file' }];
  expect(layout.nativeDiffIsNew(source, snapshot, 'a.ts', null)).toBe(false);
  expect(layout.nativeDiffIsNew(source, snapshot, 'a.ts', { path: 'a.ts', patch: '--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+new' })).toBe(true);
  source.files[0].status = 'modified';
  expect(layout.nativeDiffIsNew(source, snapshot, 'a.ts', { path: 'a.ts', patch: '--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+new' })).toBe(false);
});

test('historical on-demand added status remains owned metadata for dynamic layout without current Git reads', async () => {
  const calls: string[] = [];
  const reader = model.createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'new.ts' }] }, async path => {
    calls.push(path); return { diff: { file: 'new.ts', before: '', after: 'historical new body', status: 'added' } };
  });
  await reader.select('new.ts'); expect(reader.state().diff?.status).toBe('added');
  const f = fixture({ reader, state: reader.state, snapshot: () => null, draft: createChangesDraft() }, 1600);
  try { expect(f.render('sheet', 'dynamic').props.layout).toBe('unified'); expect(calls).toEqual(['/api/yuri/sessions/s/changes?directory=%2Ffixture&messageID=m&file=new.ts']); } finally { f.dispose(); }
});

test('completed overwrite write tools fall back to rendering written content in unified layout when Host has no recorded diff', async () => {
  const written = '{\n  "name": "BetterMac"\n}\n';
  const calls: string[] = [];
  const reader = model.createChangesReader(
    { kind: 'turn', directory: '/workspace/BetterMac', sessionID: 's', messageID: 'm', files: [{ path: '/workspace/BetterMac/nsh.json', patch: '', after: written, additions: 3, deletions: 0, writeFallback: true }] },
    async path => {
      calls.push(path);
      if (path.includes('/changes?')) throw Object.assign(new Error('HTTP 404: change_not_found'), { status: 404 });
      return { data: [] };
    },
  );
  await reader.select('/workspace/BetterMac/nsh.json');
  const f = fixture({ reader, state: reader.state, snapshot: () => null, draft: createChangesDraft() }, 1600);
  try {
    const nodes = f.nodes(f.sheet('dynamic', () => {}));
    expect(nodes.some(node => node.type === 'NativeFilePreviewUnavailable')).toBe(false);
    const diffView = nodes.find(node => node.type === 'DiffView')!;
    expect(diffView.props).toMatchObject({ layout: 'unified', oldValue: '', newValue: written, language: '/workspace/BetterMac/nsh.json' });
    expect(calls[0]).toBe('/api/yuri/sessions/s/changes?directory=%2Fworkspace%2FBetterMac&messageID=m&file=nsh.json');
  } finally { f.dispose(); }
});

test('historical diff failures render the shared unavailable banner without raw Host text', async () => {
  let fail: () => never = () => { throw Object.assign(new Error('HTTP 502: upstream'), { status: 502 }); };
  const reads: string[] = [];
  const reader = model.createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'notes.md', after: 'written body' }] }, async path => { reads.push(path); return fail(); });
  await reader.select('notes.md');
  const f = fixture({ reader, state: reader.state, snapshot: () => null, draft: createChangesDraft() }, 402);
  try {
    const texts = (root: Element) => f.nodes(root).filter(node => node.type === 'Text').map(node => node.children.join(''));
    let nodes = f.nodes(f.sheet('inline', () => {}));
    let banner = nodes.find(node => node.type === 'NativeFilePreviewUnavailable')!;
    expect(banner.props).toMatchObject({ testID: 'changes-diff-unavailable', error: true, message: 'diffView.state.failedToLoadDiff', retryTestID: 'changes-diff-refresh' });
    expect(texts(f.sheet('inline', () => {})).some(text => text.includes('HTTP 502'))).toBe(false);
    expect(nodes.some(node => node.type === 'Button' && node.props.testID === 'changes-diff-refresh')).toBe(false);
    fail = () => { throw Object.assign(new Error('HTTP 400: messageID is required'), { status: 400 }); };
    (banner.props.retry as () => void)(); await settle();
    expect(reads).toHaveLength(2);
    nodes = f.nodes(f.sheet('inline', () => {}));
    banner = nodes.find(node => node.type === 'NativeFilePreviewUnavailable')!;
    expect(banner.props.message).toBe('mobile.changes.diffDetail.historyUnavailable');
    expect(banner.props.retry).toBeUndefined();
    expect(nodes.some(node => node.props.testID === 'changes-diff-refresh')).toBe(false);
    expect(texts(f.sheet('inline', () => {})).some(text => text.includes('HTTP 400') || text.includes('messageID'))).toBe(false);
  } finally { f.dispose(); }
});

test('a retained diff reports refresh failure through NativeToast instead of an inline banner', async () => {
  let fail = false;
  const reader = model.createChangesReader({ kind: 'workspace', directory: '/fixture' }, async path => {
    if (path.startsWith('/api/git/status?')) return { isClean: false, files: [{ path: 'a.ts', index: 'M', working_dir: 'M' }] };
    if (fail) throw Object.assign(new Error('HTTP 503: Neutral diff offline'), { status: 503 });
    return { original: 'old', modified: 'new' };
  });
  await reader.refresh(); await reader.select('a.ts'); fail = true; await reader.retryDiff();
  const f = fixture({ reader, state: reader.state, snapshot: () => reader.state().snapshot, draft: createChangesDraft() }, 402);
  try {
    const nodes = f.nodes(f.sheet('inline', () => {}));
    expect(nodes.some(node => node.type === 'NativeFilePreviewUnavailable')).toBe(false);
    expect(nodes.some(node => node.type === 'DiffView')).toBe(true);
    const toast = nodes.find(node => node.type === 'NativeToast' && node.props.testID === 'changes-diff-error')!;
    expect(toast.props.message).toMatchObject({ kind: 'error', title: 'diffView.state.failedToLoadDiff', action: { label: 'diffView.actions.retry' } });
  } finally { f.dispose(); }
});

test.each(['inline', 'side-by-side'] as const)('production %s diff retains native hunk ref, target navigation and stale-completion fence', async preference => {
  const patch = '@@ -8,2 +8,2 @@\n same\n-old\n+new\n@@ -120 +120 @@\n-old target\n+new target';
  const f = fixture(undefined, 1200), onReady = vi.fn(), onError = vi.fn(), goToHunk = vi.fn(); let current = true;
  try {
    const ref = { hunks: vi.fn(async () => [{ index: 0, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }, { index: 1, oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }]), goToHunk };
    const view = f.document({ diff: { path: 'history.ts', patch }, wrap: true, layout: preference === 'side-by-side' ? 'split' : 'unified', current: () => current, targetLine: 120, onReady, onError });
    (view.props.ref as (ref: unknown) => void)(ref); await settle();
    (view.props.onScroll as () => void)(); expect(goToHunk).toHaveBeenCalledExactlyOnceWith(1);
    expect(onReady).toHaveBeenCalled(); expect(view.props.softWrap).toBe(true); expect(view.props.patch).toBe(patch); expect(view.props.oldValue).toBeUndefined();
    const adopted = onReady.mock.calls.length; current = false; (view.props.onStatsChange as () => void)(); await settle();
    expect(onReady).toHaveBeenCalledTimes(adopted); expect(goToHunk).toHaveBeenCalledTimes(1); expect(onError).not.toHaveBeenCalled();
  } finally { f.dispose(); }
});

test.each([
  ['inline', false, 'unified'], ['inline', true, 'unified'],
  ['side-by-side', false, 'split'], ['side-by-side', true, 'split'],
] as const)('production %s diff (wrap=%s) enables only body text selection and preserves native parts', (preference, wrap, expectedLayout) => {
  const f = fixture(), diff = { path: 'selection.ts', before: 'const value = "old";', after: 'const value = "new";' };
  try {
    const view = f.document({ diff, wrap, layout: expectedLayout, current: () => true, onReady: () => {}, onError: () => {} });
    expect(view.type).toBe('DiffView');
    expect(view.props).toEqual({
      testID: 'changes-native-diff', class: 'flex-1', ref: expect.any(Function),
      patch: undefined, oldValue: diff.before, newValue: diff.after, language: diff.path,
      layout: expectedLayout, inline: 'word', indicators: 'classic', contextLines: 3, softWrap: wrap, lineNumbers: true, background: true,
      fontFamily: 'monospace', fontSize: 13, lineHeight: 20,
      classes: {
        side: 'bg-background text-foreground', content: 'select-text', gutter: 'bg-background', lineNumber: 'text-muted-foreground',
        lineAdded: 'bg-success/10', lineDeleted: 'bg-destructive/10', wordAdded: 'bg-success/20', wordDeleted: 'bg-destructive/20',
        indicatorAdded: 'text-success', indicatorDeleted: 'text-destructive', separator: 'bg-secondary text-muted-foreground',
      },
      onStatsChange: expect.any(Function), onScroll: expect.any(Function),
    });
    expect(view.children).toEqual([]);
  } finally { f.dispose(); }
});

test('workspace changes view avoids duplicate refresh icons, commit resize bar, zero diff counts, and heavy dividers', async () => {
  const buildWorkspace = async (
    status: Record<string, unknown>,
    remotes: Array<{ name: string }>,
    workspaceProps: Record<string, unknown> = {},
    options: { platform?: { os: string; desktop?: boolean }; draftMessage?: string } = {},
  ) => {
    const cleanups: Array<() => void> = [];
    const signal = <T>(initial: T) => {
      let value = initial;
      return Object.assign(() => value, { set: (next: T) => { value = next; } });
    };
    const h = (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({ type, props: props ?? {}, children });
    const request = async (requestPath: string) => {
      if (requestPath.startsWith('/api/git/status?')) return status;
      if (requestPath.startsWith('/api/git/remotes?')) return remotes;
      return {};
    };
    const reader = model.createChangesReader({ kind: 'workspace', directory: '/fixture' }, request);
    await reader.refresh();
    const createStore = <T extends Record<string, unknown>>(initial: T) => {
      const entries = Object.fromEntries(Object.keys(initial).map(key => [key, signal(initial[key])])) as Record<string, ReturnType<typeof signal>>;
      const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
        if (typeof keyOrPatch === 'string') entries[keyOrPatch]?.set(value);
        else for (const [k, v] of Object.entries(keyOrPatch)) entries[k]?.set(v);
      };
      return [entries, set];
    };
    const createKeySet = <K extends string = string>() => {
      const members = new Set<K>();
      return { has: (k: K) => members.has(k), add: (k: K) => { members.add(k); }, delete: (k: K) => { members.delete(k); }, toggle: (k: K) => { if (members.has(k)) { members.delete(k); return false; } members.add(k); return true; } };
    };
    const createActive = (active?: () => boolean) => { const alive = signal(true); cleanups.push(() => alive.set(false)); return () => alive() && (active ? active() : true); };
    const imports: Record<string, unknown> = {
      './kit': { createActive, createKeySet, createStore },
      nsh: {
        cleanup: (work: () => void) => cleanups.push(work), signal, computed: (read: () => unknown) => read,
        lifecycle: () => 'active', reduceMotion: () => false,
        platform: options.platform ?? { os: 'ios', desktop: false },
        untracked: (work: () => unknown) => work(), token: (name: string) => `var(--${name})`,
        Storage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
        View: 'View', Text: 'Text', List: 'List',
      },
      'nsh/base': { Button: 'Button', Input: 'Input' },
      './confirm-dialog': { showNativeConfirm: async () => ({ action: 'cancel' }) },
      './error-notice': { NativeToast: 'NativeToast' },
      './chat-changes-tree.js': await import('./chat-changes-tree.js'),
      './i18n': { t: (key: string) => key },
      './Icon': { Icon: 'Icon' },
      './file-type-icon': { NativeFileTypeIcon: 'NativeFileTypeIcon' },
      './appearance': { nativeAgentPaletteTokens: () => ({ '--status-warning': '#f59e0b', '--status-info': '#38bdf8' }) },
      './state': { app: { runtimeScope: () => ({ hostID: 'fixture-host', lease: 'l1' }) }, captureHostRequest: () => request },
      './runtime': { bindRemoteRequest: () => request },
      './desktop-git-workspace': {}, './chat-changes-model': model,
      './chat-changes-actions': await import('./chat-changes-actions'),
      './chat-changes-generation': await import('./chat-changes-generation'),
      './desktop-illustrations': { DesktopGitCleanEmpty: 'DesktopGitCleanEmpty' },
      './desktop-motion': {
        DESKTOP_GLASS_PILL_ACTIVE_STYLE: { transform: [{ scale: 0.97 }] },
        DESKTOP_SEND_ACTIVE_STYLE: { transform: [{ scale: 0.96 }] },
        desktopGlassPillHoverStyle: () => ({ backgroundColor: 'rgba(255, 255, 255, 0.07)' }),
        desktopSendButtonHoverStyle: () => ({ opacity: 0.92 }),
        desktopSpringTransition: () => ({ transitionProperty: 'opacity' }),
      },
      './mobile-press-motion': { mobilePressClass: () => '' },
      './desktop-theme': {
        desktopButtonHoverStyle: () => ({ backgroundColor: 'rgba(255, 255, 255, 0.20)' }),
        desktopButtonStyle: () => ({ height: 28, paddingHorizontal: 10, borderRadius: 8, backgroundColor: 'rgba(255, 255, 255, 0.14)', borderWidth: 0.5, borderColor: 'rgba(255, 255, 255, 0.16)' }),
        desktopColorWithAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
        desktopGlassComposerStyle: (radius = 24) => ({
          borderRadius: radius,
          borderCurve: 'continuous',
          borderWidth: 0,
          backgroundColor: 'transparent',
          glassEffect: options.platform?.os === 'macos' ? 'regular' : undefined,
        }),
        desktopGlassDividerColor: () => 'rgba(255, 255, 255, 0.06)',
        desktopGlassInsetFill: () => 'rgba(255, 255, 255, 0.065)',
        desktopPalette: () => ({
          dark: true,
          background: '#18181b',
          foreground: '#fafafa',
          mutedForeground: '#a1a1aa',
          card: '#1e1e22',
          workspaceSurface: '#ffffff',
          composerSurface: '#222226',
          success: '#22c55e',
        }),
      },
      './glass-surface': { hasMacGlass: () => options.platform?.os === 'macos' },
      './model': { errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)) },
    };
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-changes-workspace.tsx');
    const lazyIf: ts.TransformerFactory<ts.SourceFile> = context => sourceFile => {
      const visit = (node: ts.Node): ts.Node => {
        if (ts.isJsxElement(node) && ts.isIdentifier(node.openingElement.tagName) && node.openingElement.tagName.text === 'If') {
          const props = node.openingElement.attributes.properties.map(attr => {
            if (ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) && attr.name.text === 'when' && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
              const body = ts.visitNode(attr.initializer.expression, visit) as ts.Expression;
              return context.factory.updateJsxAttribute(attr, attr.name, context.factory.createJsxExpression(undefined, context.factory.createArrowFunction(undefined, undefined, [], undefined, undefined, body)));
            }
            return ts.visitNode(attr, visit) as ts.JsxAttributeLike;
          });
          const opening = context.factory.updateJsxOpeningElement(node.openingElement, node.openingElement.tagName, node.openingElement.typeArguments, context.factory.createJsxAttributes(props));
          return context.factory.updateJsxElement(node, opening, ts.visitNodes(node.children, visit) as ts.NodeArray<ts.JsxChild>, node.closingElement);
        }
        return ts.visitEachChild(node, visit, context);
      };
      return ts.visitNode(sourceFile, visit) as ts.SourceFile;
    };
    const javascript = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
      transformers: { before: [lazyIf] },
    }).outputText;
    const exports: { NativeWorkspaceChanges?: (props: Record<string, unknown>) => Element } = {};
    const expand = (value: unknown): Element[] => {
      if (!value || typeof value !== 'object') return [];
      const element = value as Element;
      if (element.type === 'If') {
        const when = typeof element.props.when === 'function' ? (element.props.when as () => unknown)() : element.props.when;
        return when ? element.children.flatMap(expand) : expand(element.props.else);
      }
      if (element.type === 'Each') {
        const list = Array.isArray(element.props.of) ? element.props.of : [];
        const render = element.children[0] as ((item: () => unknown) => unknown) | undefined;
        return render ? list.flatMap(item => expand(render(() => item))) : [];
      }
      if (element.type === 'List') {
        const list = Array.isArray(element.props.each) ? element.props.each : [];
        const render = element.children[0] as ((item: () => unknown) => unknown) | undefined;
        return [element, ...(render ? list.flatMap(item => expand(render(() => item))) : [])];
      }
      return [element, ...element.children.flatMap(expand)];
    };
    vm.runInNewContext(javascript, {
      exports,
      require: (name: string) => { if (name === './appearance-colors') return imports.nsh; if (!(name in imports)) throw new Error('Unbound workspace import: ' + name); return imports[name]; },
      h, Fragment: 'Fragment', If: 'If', Each: 'Each',
    });
    const draft = createChangesDraft();
    if (options.draftMessage !== undefined) draft.replace(options.draftMessage, []);
    const tree = exports.NativeWorkspaceChanges!({
      owner: { reader, state: reader.state, draft },
      active: true, bottomInset: 0, ...workspaceProps,
    });
    await settle();
    return {
      nodes: expand(tree),
      dispose: () => cleanups.splice(0).reverse().forEach(work => work()),
    };
  };

  const idle = await buildWorkspace({
    isClean: false, current: 'release/0.4.0-integration', ahead: 0, behind: 0,
    files: [{ path: 'src/app.ts', index: ' ', working_dir: 'M' }],
    diffStats: { 'src/app.ts': { insertions: 26, deletions: 0 } },
  }, [{ name: 'origin' }]);
  try {
    const refreshIcons = idle.nodes.filter(node => node.type === 'Icon' && node.props.name === 'refresh');
    expect(refreshIcons).toHaveLength(1);
    expect(idle.nodes.some(node => node.props.testID === 'changes-sync')).toBe(false);
    expect(idle.nodes.some(node => node.props.testID === 'changes-commit-resize')).toBe(false);

    const texts = idle.nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
    expect(texts).toContain('+26');
    expect(texts).not.toContain('−0');

    const stageButton = idle.nodes.find(node => node.props.testID === 'changes-stage-src/app.ts')!;
    expect((stageButton.children[0] as Element).type).toBe('Icon');
    expect((stageButton.children[0] as Element).props.name).toBe('add');

    const generateButton = idle.nodes.find(node => node.props.testID === 'changes-generate')!;
    const commitButton = idle.nodes.find(node => node.props.testID === 'changes-commit')!;
    const pushButton = idle.nodes.find(node => node.props.testID === 'changes-commit-sync')!;
    expect(String(generateButton.props.class)).toContain('flex-row');
    expect(String(generateButton.props.class)).toContain('h-10');
    expect(String(commitButton.props.class)).toContain('flex-row');
    expect(String(commitButton.props.class)).toContain('h-10');
    expect(String(pushButton.props.class)).toContain('size-10');

    const commitFooter = idle.nodes.find(node => node.type === 'View' && (node.props.style as Record<string, unknown> | undefined)?.borderTopWidth === 0.5);
    expect(commitFooter).toBeDefined();
    expect(idle.nodes.some(node => typeof node.props.class === 'string' && node.props.class.includes('border-t'))).toBe(false);
  } finally { idle.dispose(); }

  const ahead = await buildWorkspace({
    isClean: false, current: 'release/0.4.0-integration', ahead: 2, behind: 1,
    files: [{ path: 'src/app.ts', index: 'M', working_dir: ' ' }],
    diffStats: { 'src/app.ts': { insertions: 0, deletions: 4 } },
  }, [{ name: 'origin' }]);
  try {
    expect(ahead.nodes.filter(node => node.type === 'Icon' && node.props.name === 'refresh')).toHaveLength(1);
    const syncButton = ahead.nodes.find(node => node.props.testID === 'changes-sync')!;
    expect(syncButton).toBeDefined();
    expect(ahead.nodes.some(node => node.type === 'Icon' && node.props.name === 'arrow-left-right')).toBe(true);
    const texts = ahead.nodes.filter(node => node.type === 'Text').map(node => node.children.join(''));
    expect(texts).toContain('↑2');
    expect(texts).toContain('↓1');
    expect(texts).toContain('−4');
    expect(texts).not.toContain('+0');
  } finally { ahead.dispose(); }

  const compactMulti = await buildWorkspace({
    isClean: false, current: 'feat/nsh-desktop', ahead: 0, behind: 0,
    files: [
      { path: 'packages/gateway/a.ts', index: 'M', working_dir: ' ' },
      { path: 'packages/gateway/b.ts', index: ' ', working_dir: 'M' },
    ],
    diffStats: {
      'packages/gateway/a.ts': { insertions: 10, deletions: 2 },
      'packages/gateway/b.ts': { insertions: 5, deletions: 1 },
    },
  }, [{ name: 'origin' }], { compact: true });
  try {
    // Single-layer header: no separate branch header bar and no collapse-directories clutter.
    expect(compactMulti.nodes.some(node => node.type === 'Icon' && node.props.name === 'git-branch')).toBe(false);
    expect(compactMulti.nodes.some(node => typeof node.props.testID === 'string' && node.props.testID.startsWith('changes-collapse-directories-'))).toBe(false);
    // Refresh and view-mode appear once (on the first group header only), not duplicated on the second group.
    expect(compactMulti.nodes.filter(node => node.props.testID === 'changes-refresh')).toHaveLength(1);
    expect(compactMulti.nodes.filter(node => node.props.testID === 'changes-view-mode')).toHaveLength(1);
    expect(compactMulti.nodes.filter(node => node.props.testID === 'changes-revert-all')).toHaveLength(1);
    // Both group headers, directory rows, and file rows share aligned pr-2 + gap-0 trailing rail geometry.
    const stagedHeader = compactMulti.nodes.find(node => node.props.testID === 'changes-group-staged');
    const workingHeader = compactMulti.nodes.find(node => node.props.testID === 'changes-group-working');
    expect(stagedHeader).toBeDefined();
    expect(workingHeader).toBeDefined();
    const rowViews = compactMulti.nodes.filter(node => node.type === 'View' && typeof node.props.class === 'string' && String(node.props.class).includes('h-7') && String(node.props.class).includes('pr-2') && String(node.props.class).includes('gap-0'));
    expect(rowViews.length).toBeGreaterThanOrEqual(4);
  } finally { compactMulti.dispose(); }

  const compactClean = await buildWorkspace({
    isClean: true, current: 'feat/nsh-desktop', ahead: 0, behind: 0,
    files: [],
    diffStats: {},
  }, [{ name: 'origin' }], { compact: true });
  try {
    expect(compactClean.nodes.some(node => node.props.testID === 'changes-compact-clean-header')).toBe(true);
    expect(compactClean.nodes.filter(node => node.props.testID === 'changes-refresh')).toHaveLength(1);
    expect(compactClean.nodes.some(node => node.type === 'Icon' && node.props.name === 'git-branch')).toBe(false);
    const emptyState = compactClean.nodes.find(node => node.type === 'DesktopGitCleanEmpty');
    expect(emptyState).toBeDefined();
    expect(emptyState?.props.testID).toBe('changes-clean-empty');
    expect(emptyState?.props.artworkTestID).toBe('changes-clean-empty-artwork');
    expect(emptyState?.props.compact).toBe(true);
  } finally { compactClean.dispose(); }

  const desktopUnstaged = await buildWorkspace({
    isClean: false, current: 'feat/nsh-desktop', ahead: 0, behind: 0,
    files: [{ path: 'src/app.ts', index: ' ', working_dir: 'M' }],
    diffStats: { 'src/app.ts': { insertions: 4, deletions: 1 } },
  }, [{ name: 'origin' }], { compact: true, bottomInset: 12 }, { platform: { os: 'macos', desktop: true } });
  try {
    const commitCard = desktopUnstaged.nodes.find(node => node.props.testID === 'changes-commit-card')!;
    expect(commitCard).toBeDefined();
    expect(commitCard.props.style).toMatchObject({
      borderRadius: 16,
      borderCurve: 'continuous',
      backgroundColor: 'transparent',
      glassEffect: 'regular',
    });
    expect(desktopUnstaged.nodes.some(node => node.props.testID === 'changes-commit-scrim')).toBe(true);
    expect(desktopUnstaged.nodes.some(node => node.props.testID === 'changes-staged-badge')).toBe(false);

    const listNode = desktopUnstaged.nodes.find(node => node.props.testID === 'changes-workspace-list')!;
    expect(typeof listNode.props.footer).toBe('function');

    const inputNode = desktopUnstaged.nodes.find(node => node.props.testID === 'changes-commit-message')!;
    expect(inputNode.props.class).toBeUndefined();
    expect(inputNode.props.style).toMatchObject({
      borderRadius: 10,
      borderCurve: 'continuous',
      backgroundColor: 'rgba(255, 255, 255, 0.065)',
      borderColor: 'transparent',
    });

    const generateButton = desktopUnstaged.nodes.find(node => node.props.testID === 'changes-generate')!;
    const commitButton = desktopUnstaged.nodes.find(node => node.props.testID === 'changes-commit')!;
    const pushButton = desktopUnstaged.nodes.find(node => node.props.testID === 'changes-commit-sync')!;
    expect(generateButton.props.style).toMatchObject({ height: 28, borderRadius: 999, opacity: 0.42 });
    expect(commitButton.props.style).toMatchObject({ height: 28, borderRadius: 999, opacity: 0.42 });
    expect(pushButton.props.style).toMatchObject({
      width: 28,
      height: 28,
      borderRadius: 999,
      backgroundColor: 'rgba(255, 255, 255, 0.065)',
      opacity: 0.48,
    });
  } finally { desktopUnstaged.dispose(); }

  const desktopReady = await buildWorkspace({
    isClean: false, current: 'feat/nsh-desktop', ahead: 0, behind: 0,
    files: [{ path: 'src/app.ts', index: 'M', working_dir: ' ' }],
    diffStats: { 'src/app.ts': { insertions: 4, deletions: 1 } },
  }, [{ name: 'origin' }], { compact: true, bottomInset: 12 }, { platform: { os: 'macos', desktop: true }, draftMessage: 'feat: glass commit dock' });
  try {
    expect(desktopReady.nodes.some(node => node.props.testID === 'changes-staged-badge')).toBe(true);
    const commitButton = desktopReady.nodes.find(node => node.props.testID === 'changes-commit')!;
    const pushButton = desktopReady.nodes.find(node => node.props.testID === 'changes-commit-sync')!;
    expect(commitButton.props.style).toMatchObject({
      height: 28,
      borderRadius: 999,
      backgroundColor: 'rgba(255, 255, 255, 0.14)',
    });
    expect(pushButton.props.style).toMatchObject({
      width: 28,
      height: 28,
      borderRadius: 999,
      backgroundColor: '#fafafa',
    });
  } finally { desktopReady.dispose(); }

  let expandedCommit = 0;
  const desktopCollapsedCommit = await buildWorkspace({
    isClean: false, current: 'feat/nsh-desktop', ahead: 0, behind: 0,
    files: [{ path: 'src/app.ts', index: 'M', working_dir: ' ' }],
    diffStats: { 'src/app.ts': { insertions: 4, deletions: 1 } },
  }, [{ name: 'origin' }], { compact: true, bottomInset: 12, commitCollapsed: true, onExpandCommit: () => { expandedCommit += 1; } }, { platform: { os: 'macos', desktop: true } });
  try {
    expect(desktopCollapsedCommit.nodes.some(node => node.props.testID === 'changes-commit-card')).toBe(false);
    const bar = desktopCollapsedCommit.nodes.find(node => node.props.testID === 'changes-commit-collapsed-bar')!;
    expect(bar).toBeDefined();
    expect(typeof bar.props.onPress).toBe('function');
    (bar.props.onPress as () => void)();
    expect(expandedCommit).toBe(1);
  } finally { desktopCollapsedCommit.dispose(); }

  const compactCleanInline = await buildWorkspace({
    isClean: true, current: 'main', ahead: 0, behind: 0,
    files: [],
    diffStats: {},
  }, [{ name: 'origin' }], { compact: true, hideCleanIllustration: true }, { platform: { os: 'macos', desktop: true } });
  try {
    expect(compactCleanInline.nodes.some(node => node.props.testID === 'changes-clean-inline')).toBe(true);
    expect(compactCleanInline.nodes.some(node => node.type === 'DesktopGitCleanEmpty')).toBe(false);
  } finally { compactCleanInline.dispose(); }
});
