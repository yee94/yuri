import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import ts from 'typescript';
import { beforeEach, expect, it, vi } from 'vitest';
import { appearanceFromSettings } from './appearance-core';
import { nativeBtwQuestion } from './chat-btw-model';
import { voiceTestTranscriptDocument } from './settings-voice-test-presentation';

const boundary = vi.hoisted(() => ({ request: vi.fn(), native: vi.fn(), loadDevice: vi.fn(), effects: vi.fn(), layout: vi.fn(), readmeLink: vi.fn() }));
vi.mock('nsh', () => ({
  signal: <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); },
  colorScheme: () => 'light', effect: boundary.effects,
  computed: <T>(read: () => T) => read,
  token: () => '#808080',
}));
vi.mock('./state', () => ({ app: {}, captureHostRequest: boundary.request, epoch: () => 1 }));
vi.mock('./runtime', () => ({ native: boundary.native }));
vi.mock('./device-appearance', () => ({ deviceAppearance: () => null, loadDeviceAppearance: boundary.loadDevice }));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
import { nativeAppearance, nativeCodeTextViewStyles, nativeChatTextStyle, nativeToolPaletteTokens } from './appearance';
import { nativeAssistantMarkdownTextStyle, nativeMarkdownTableStyles, nativeTranscriptMarkdownStyles } from './transcript-body-markdown';

const inspectorCodeTextStyle = (baseLineHeight = 20) => {
  const base = nativeChatTextStyle('code');
  return { ...base, lineHeight: baseLineHeight * (base.fontSize ?? 13) / 13 };
};

const root = path.dirname(fileURLToPath(import.meta.url));
function productionSources(directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || ['node_modules', 'tests', 'scripts', 'assets'].includes(entry.name)) return [];
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return productionSources(file);
    return /\.tsx$/.test(entry.name) && !/(?:\.test|-fixture|-test-app)\.tsx$/.test(entry.name) ? [path.relative(root, file)] : [];
  });
}
function textViews(file: string) {
  const source = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set(['TextView', 'NativeMessageText', 'NativeConversationMessageText']);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'nsh/base') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const imported of bindings.elements) {
      if ((imported.propertyName ?? imported.name).text === 'TextView') names.add(imported.name.text);
    }
    if (bindings && ts.isNamespaceImport(bindings)) names.add(`${bindings.name.text}.TextView`);
  }
  const nodes: ts.JsxSelfClosingElement[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) && names.has(node.tagName.getText(source))) nodes.push(node);
    if (ts.isJsxOpeningElement(node) && names.has(node.tagName.getText(source))) throw new Error(`Paired TextView needs an explicit renderer fixture: ${file}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  const codeStyle = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'codeTextStyle');
  const codeStyleSource = codeStyle ? `${codeStyle.getText(source)}\n` : '';
  return nodes.map(node => {
    const code = ts.transpileModule(`${codeStyleSource}(${node.getText(source)})`, { compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: 'h', target: ts.ScriptTarget.ES2022 } }).outputText;
    // Render the actual production JSX props only. Components, lifecycle, routes,
    // event handlers and transport are never mounted or invoked by this harness.
    return (richMode = false, role: 'user' | 'assistant' = 'assistant') => new Script(code).runInNewContext({
      TextView: 'TextView', NativeMessageText: 'TextView', NativeConversationMessageText: 'TextView', h: (_type: unknown, props: Record<string, unknown>) => props,
       nativeCodeTextViewStyles, nativeChatTextStyle, nativeAssistantMarkdownTextStyle, nativeMarkdownTableStyles, nativeTranscriptMarkdownStyles, nativeToolPaletteTokens, inspectorCodeTextStyle,
       stableMarkdownTextStyle: (styleRole: 'markdown' | 'assistant' | 'assistant-markdown' | 'user', color?: string) => ({
         ...(styleRole === 'assistant-markdown' ? nativeAssistantMarkdownTextStyle() : nativeChatTextStyle(styleRole)),
         ...(color !== undefined ? { color } : {}),
       }),
       stableTranscriptMarkdownStyles: (styleRole: 'user' | 'assistant', compact?: boolean, color?: string) => nativeTranscriptMarkdownStyles(styleRole, compact, color),
       CODE_BLOCK_ACTIONS: [{ id: 'copy' }],
       quoteSearch: () => null, partSearchHighlight: () => undefined, onQuoteSelection: undefined,
       contactSessionRefContext: () => undefined, contactToneColor: () => undefined,
       token: (key: string) => nativeAppearance.current()?.cssVars.light[key],
      text: (value: unknown) => String(value ?? ''), record: (value: unknown) => value ?? {}, t: (key: string) => key,
      task: () => ({ execution: { prompt: 'task `inline`\n```ts\nconst task = 1\n```' } }),
      exec: () => ({ prompt: 'task `inline`\n```ts\nconst task = 1\n```' }),
      prefix: () => 'tool-shell-inspector',
      formatted: () => '{"status":"ok"}', full: () => true, body: () => 'Result `inline`',
      color: () => nativeAppearance.current()?.cssVars.light.foreground,
      style: () => ({ ...nativeChatTextStyle('assistant'), color: nativeAppearance.current()?.cssVars.light.foreground }),
      turn: () => ({ question: 'Question `inline`', quotes: [], answer: 'BTW `inline`\n```ts\nconst btw = 1\n```' }), nativeBtwQuestion,
       props: { target: { kind: 'session', id: 's', directory: '/work' }, card: { summary: 'summary `inline`', error: {} }, job: { id: 'job-fixture', status: 'failed' },
        parsed: { cleanBody: '{"status":"ok"}', rawOutput: 'raw `output`', isJson: true }, command: 'echo ok', codeLanguage: 'bash', current: () => true,
        onOpenReadmeLink: boundary.readmeLink,
        part: { key: 'part-fixture', source: { type: 'text', text: 'body `inline`\n```ts\nconst body = 1\n```' } },
         value: 'literal tool `output`', content: 'thought `inline`\n```ts\nconst thought = 1\n```', source: 'graph TD; A --> B',
        body: { row: { messages: [], tail: { id: 'msg-tail' } }, current: () => true, target: { kind: 'session', id: 's', directory: '/work' } },
        styles: nativeCodeTextViewStyles(), selectable: true },
       options: () => ({ math: true }), extensions: () => [], document: () => undefined, marked: () => undefined, referenceContext: () => ({}), nativeMessageReferenceContext: () => ({}), renderImage: () => null,
      current: () => true, styles: nativeCodeTextViewStyles, skillPreview: () => ({ markdown: 'Skill `inline`' }), nativeSkillMarkdownOptions: {}, notes: () => 'Release `notes`',
      contactStyles: () => nativeTranscriptMarkdownStyles(role), contactTextStyle: () => nativeChatTextStyle(role), assistantContactTextStyle: () => nativeChatTextStyle(role), seed: () => '',
      route: { content: '# README\n```ts\nconst readme = 1\n```' },
       expanded: () => true, s: { expanded: () => true }, errorLines: () => ['error first', 'error second', 'error third'],
      content: () => file === 'resources.tsx' ? { text: 'resource `inline`\n```ts\nconst resource = 1\n```' } : 'content `inline`\n```ts\nconst content = 1\n```',
       rich: () => richMode, name: () => 'fixture.ts', active: () => true,
       markdownBody: () => 'resource `inline`\n```ts\nconst resource = 1\n```',
       speech: undefined, viewerOwner: 'resource-preview', speechDocumentID: () => 'resource-preview', speechFollow: undefined,
      readme: () => ({ readme: '# README\n```ts\nconst readme = 1\n```' }), readmeLink: boundary.readmeLink,
      ui: { readme: () => ({ readme: '# README\n```ts\nconst readme = 1\n```' }) },
      runLink: (work: () => Promise<void>) => work(),
      execution: () => ({ prompt: 'execution `inline`\n```ts\nconst prompt = 1\n```' }),
      value: (_key: string) => file === 'message-text.tsx' ? { body: 'Quoted `body`' } : 'system `inline`\n```ts\nconst system = 1\n```', key: 'system',
      m: () => ({ role, text: 'archive `inline`\n```ts\nconst archive = 1\n```', reasoning: 'archive thought `inline`' }),
      message: () => ({ role, text: 'archive `inline`\n```ts\nconst archive = 1\n```', reasoning: 'archive thought `inline`' }),
      presentation: () => ({ content: 'reasoning `inline`\n```ts\nconst reasoning = 1\n```' }),
       role: () => role, clamped: () => true, measured: { set: boundary.layout },
       markdownLinks: () => 'open', markdownOptions: (_body: unknown, streaming = true) => ({ streaming }), running: () => false, summary: () => 'Compaction `summary`',
      details: () => ({ output: 'tool task `inline`\n```ts\nconst output = 1\n```' }),
      rowStyle: () => ({ fontSize: 12, lineHeight: 18, fontFamily: 'Tool Body Fixture' }),
      state: () => ({ partial: 'literal `inline`\n```ts\nconst literal = 1\n```' }), voiceTestTranscriptDocument,
    }) as Record<string, unknown>;
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  nativeAppearance.current.set({ ...await appearanceFromSettings({ fontSize: 75 }, async () => ({})), codeFontSize: 100,
    uiFontFamily: 'Body Fixture', monoFontFamily: 'Code Fixture', assistantFontFamilies: { light: 'Assistant Fixture', dark: 'Assistant Fixture' }, unsupportedFonts: [] });
});

const consumers = productionSources().map(file => ({ file, renders: textViews(file) })).filter(({ renders }) => renders.length > 0);
const defaultStyleConsumers = [
  'settings-about-update-view.tsx',
  'settings-voice-test.tsx',
  'desktop-workbench.tsx',
  'desktop-prompt-navigator.tsx',
];
const stableProps = (props: Record<string, unknown>) => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(props).filter(([key]) => key !== 'styles')),
  (_key, value: unknown) => typeof value === 'function' ? value.toString() : value));

it('discovers every production TextView, including import aliases, and explicitly accounts for all code and literal consumers', () => {
  expect(Object.fromEntries(consumers.map(({ file, renders }) => [file, renders.length]))).toEqual({
    'application.tsx': 1, 'chat-btw.tsx': 2, 'desktop-btw.tsx': 2, 'desktop-prompt-navigator.tsx': 2,
    'desktop-schedules.tsx': 1, 'desktop-workbench.tsx': 1, 'resources.tsx': 1, 'schedules.tsx': 1, 'schedules-run-view.tsx': 2,
    'search-output-inspector.tsx': 1, 'settings-archive.tsx': 2, 'settings-collections.tsx': 1,
    'settings-plugin-runtime.tsx': 1, 'settings-skill-files.tsx': 1, 'setup-tour.tsx': 1,
    'transcript-body.tsx': 6, 'transcript-tools.tsx': 3, 'message-text.tsx': 3, 'message-mermaid.tsx': 1,
    'settings-about-update-view.tsx': 1, 'settings-voice-test.tsx': 1, 'shell-output-inspector.tsx': 2,
  });
  expect(textViews('settings-about-update-view.tsx')[0]()).toMatchObject({ markdown: 'Release `notes`', links: 'report' });
  expect(textViews('settings-about-update-view.tsx')[0]().styles).toBeUndefined();
});

it.each([50, 100, 200])('every actual code TextView uses %i%% code size while preserving body, selection/link/action props and all handler bodies', scale => {
  const codeConsumers = consumers.filter(({ file }) => !defaultStyleConsumers.includes(file)).flatMap(({ file, renders }) => {
    return renders.flatMap(render => (file === 'resources.tsx' ? [false, true] : [false]).flatMap(rich => (['user', 'assistant'] as const).map(role => {
      const mountedProps = () => {
        try { return render(rich, role); }
        catch (error) { throw new Error(`${file}: ${String(error)}`, { cause: error }); }
      };
      return { file, render: mountedProps, before: mountedProps() };
    })));
  });
  nativeAppearance.current.set({ ...nativeAppearance.current()!, codeFontSize: scale });
  const rawInspectorFiles = new Set(['shell-output-inspector.tsx', 'search-output-inspector.tsx']);
  for (const { file, render, before } of codeConsumers) {
      const props = render(), styles = props.styles as ReturnType<typeof nativeCodeTextViewStyles>;
      if (file === 'resources.tsx') {
        expect(styles.tableScroll, file).toEqual(nativeMarkdownTableStyles().tableScroll);
        expect(props.style, file).toBeUndefined();
      } else if (file === 'schedules-run-view.tsx' && !props.document) {
        expect(styles).toEqual(nativeTranscriptMarkdownStyles('assistant'));
      } else if (['schedules-run-view.tsx', 'desktop-schedules.tsx', 'settings-collections.tsx', 'settings-skill-files.tsx'].includes(file)) {
        expect(styles).toEqual({ ...nativeCodeTextViewStyles(), root: { color: nativeAppearance.current()?.cssVars.light.foreground } });
      } else if (rawInspectorFiles.has(file)) {
        expect(Object.keys(styles), file).toEqual(['codeBlockCode']);
      } else if (!['chat-btw.tsx', 'desktop-btw.tsx', 'transcript-body.tsx', 'transcript-tools.tsx'].includes(file)) {
        expect(Object.keys(styles).sort(), file).toEqual(['code', 'codeBlockCode']);
        expect(props.style, file).toBeUndefined();
      }
      const code = { fontSize: 13 * scale / 100, fontFamily: 'Code Fixture' };
      // Raw shell/search inspectors supply one fenced block, with their own padding and no inline code.
      if (!rawInspectorFiles.has(file)) expect(styles.code, file).toEqual({ fontFamily: 'Code Fixture', fontSize: '1em' });
      const expectedLineHeight = file === 'search-output-inspector.tsx' ? 19 * scale / 100 : 20 * scale / 100;
      const expectedPadding = rawInspectorFiles.has(file) ? { padding: (styles.codeBlockCode as { padding?: number })?.padding === 8 ? 8 : 12 } : {};
      expect(styles.codeBlockCode, file).toEqual({ ...code, lineHeight: expectedLineHeight, ...expectedPadding });
      expect(stableProps(props), file).toEqual(stableProps(before));
      const previousStyles = before.styles as Record<string, unknown>;
      expect(Object.fromEntries(Object.entries(styles).filter(([key]) => key !== 'code' && key !== 'codeBlockCode')), file)
        .toEqual(Object.fromEntries(Object.entries(previousStyles).filter(([key]) => key !== 'code' && key !== 'codeBlockCode')));
      expect(props.class, file).toBe(before.class);
      expect(props.selectable, file).toBe(true); expect(props.links, file).toBe(before.links);
      expect(props.markdown, file).toBe(before.markdown);
      expect(JSON.stringify(props.document), file).toBe(JSON.stringify(before.document));
      expect(typeof props.onLinkPress, file).toBe(typeof before.onLinkPress);
      expect(typeof props.renderImage, file).toBe(typeof before.renderImage);
  }
  expect(boundary.request).not.toHaveBeenCalled(); expect(boundary.native).not.toHaveBeenCalled();
  expect(boundary.loadDevice).not.toHaveBeenCalled(); expect(boundary.effects).not.toHaveBeenCalled();
  expect(boundary.layout).not.toHaveBeenCalled(); expect(boundary.readmeLink).not.toHaveBeenCalled();
});

it('retains the actual Tour README link callback and keeps ASR backticks/fences as literal paragraphs', () => {
  for (const scale of [50, 100, 200]) {
    nativeAppearance.current.set({ ...nativeAppearance.current()!, codeFontSize: scale });
    const tour = textViews('setup-tour.tsx')[0]();
    expect(tour.links).toBe('report');
    (tour.onLinkPress as (event: { url: string }) => void)({ url: 'relative/reference.md' });
    expect(boundary.readmeLink).toHaveBeenLastCalledWith('relative/reference.md');
    const asr = textViews('settings-voice-test.tsx')[0]();
    expect(asr.styles).toBeUndefined(); expect(asr.markdown).toBeUndefined();
    expect(asr.document).toEqual(voiceTestTranscriptDocument('literal `inline`\n```ts\nconst literal = 1\n```'));
    expect(asr.selectable).toBe(true); expect(asr.links).toBe('report');
  }
  expect(boundary.readmeLink).toHaveBeenCalledTimes(3);
});

it('Chat shares the same code parts while retaining role-specific body font, leading, colors and list metadata', () => {
  for (const scale of [50, 100, 200]) {
    nativeAppearance.current.set({ ...nativeAppearance.current()!, codeFontSize: scale });
    for (const role of ['user', 'assistant'] as const) {
      const styles = nativeTranscriptMarkdownStyles(role, true), code = nativeCodeTextViewStyles();
      expect(styles.code).toEqual(code.code); expect(styles.codeBlockCode).toEqual(code.codeBlockCode);
      expect(styles.root).toEqual(nativeChatTextStyle(role));
      expect(styles.root).toMatchObject({ fontSize: 11.25, lineHeight: 18.28125, fontFamily: role === 'user' ? 'Body Fixture' : 'Assistant Fixture' });
      expect(styles.paragraph).toEqual({ fontSize: 11.25, lineHeight: 18.28125, marginTop: 0, marginBottom: 0 });
      expect(styles.listMarker).toMatchObject({ lineHeight: 18.28125, width: 'max-content' });
      expect(styles.unorderedList).toMatchObject({ fontSize: 11.25 * 1.3 });
      expect(styles.orderedList).toMatchObject({ fontSize: 11.25 * .8 });
    }
  }
});
