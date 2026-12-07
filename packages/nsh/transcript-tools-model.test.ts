import { describe, expect, it } from 'vitest';
import { isFileSearchToolName, nativeMultiFileEntries, nativeSearchFileMatches, nativeSearchOutput, nativeToolDescription, nativeToolDetails, nativeToolDuration } from './transcript-tools-model';
import { toolIconSpec } from '../ui/src/components/chat/message/parts/toolIconModel';
import { createChangesReader, type ChangesSource } from './chat-changes-model';
import { nativeDiffIsNew, nativeDiffLayout } from './chat-changes-layout';

describe('production native tool projection', () => {
  it('formats authoritative F16 timing without inventing completed elapsed time', () => {
    expect(nativeToolDuration(1000, 12400)).toBe('11.4s');
    expect(nativeToolDuration(1000, 107000)).toBe('1m 46s');
    expect(nativeToolDuration(1000, 1000)).toBe('0.1s');
    expect(nativeToolDuration(1000, undefined)).toBe('');
    expect(nativeToolDuration(1000, undefined, 2400)).toBe('1.4s');
  });
  it('reads OpenCode 2 content leaves and top-level ran/completed clocks, not fixture-only output/time fields', () => {
    const value = nativeToolDetails({ type: 'tool', id: 'neutral-call', name: 'shell', time: { ran: 1000, completed: 12400 }, state: { status: 'completed', input: { command: 'printf neutral' }, output: 'stale legacy output', content: [{ type: 'text', text: 'neutral' }, { type: 'image', data: 'not-text' }, { type: 'text', text: 'second leaf' }] } });
    expect(value).toMatchObject({ name: 'shell', command: 'printf neutral', output: 'neutral\nsecond leaf', start: 1000, end: 12400 });
    expect(nativeToolDuration(value.start, value.end)).toBe('11.4s');
  });
  it('takes child identity from live metadata, never a title containing an ID', () => {
    const details = nativeToolDetails({ tool: 'functions.task:2', metadata: { sessionID: 'old' }, state: { status: 'completed', title: 'ses_misleading', metadata: { sessionID: 'authoritative', subagent_type: 'explore', summary: [{ tool: 'read', state: { status: 'completed', title: 'Read file' } }] }, input: { sessionID: 'input-fallback' }, output: 'Result\n<task_metadata>{"sessionID":"output-fallback"}</task_metadata>' } });
    expect(details).toMatchObject({ name: 'task', sessionID: 'authoritative', agent: 'explore', output: 'Result', summary: [{ tool: 'read', state: { status: 'completed', title: 'Read file' } }] });
    expect(nativeToolDetails({ tool: 'task', state: { title: 'sessionID: imagined', input: { description: 'ses_fake' } } }).sessionID).toBeUndefined();
    expect(nativeToolDetails({ tool: 'read', state: { metadata: { sessionID: 'not-a-task' } } }).sessionID).toBeUndefined();
  });
  it('shares Web subagent aliases and explicit output metadata fallback', () => {
    expect(nativeToolDetails({ tool: 'subagent', state: { input: { subagent_type: 'reviewer' }, output: 'Done\n<task_metadata>{"sessionId":"child"}</task_metadata>' } })).toMatchObject({ sessionID: 'child', agent: 'reviewer', output: 'Done' });
  });
  it('preserves shell input, incomplete streaming input, errors, and output as text leaves', () => {
    const shell = nativeToolDetails({ tool: 'bash', state: { status: 'error', input: { command: 'pwd', options: { cwd: '/workspace' }, flags: ['a', 'b'] }, output: 'neutral output', error: { message: 'neutral error' } } });
    expect(shell).toMatchObject({ command: 'pwd', output: 'neutral output', error: 'neutral error' });
    expect(shell.fields).toEqual([{ key: 'command', value: 'pwd' }, { key: 'options.cwd', value: '/workspace' }, { key: 'flags[0]', value: 'a' }, { key: 'flags[1]', value: 'b' }]);
    expect(nativeToolDetails({ tool: 'custom', state: { input: '{"partial":' } }).streamingInput).toBe('{"partial":');
  });
  it('retains historical patches and rename destinations without querying current Git state', () => {
    const tool = nativeToolDetails({ tool: 'apply_patch', state: { metadata: { files: [{ filePath: 'old.txt', movePath: 'new.txt', diff: { patch: '@@ historical' }, before: 'old', after: 'new', additions: 1, deletions: 1 }] } } });
    expect(tool.files).toEqual([{ path: 'new.txt', patch: '@@ historical', before: 'old', after: 'new', additions: 1, deletions: 1 }]);
    expect(nativeToolDetails({ tool: 'edit', state: { input: { filePath: 'a', oldString: 'old', newString: 'new' } } }).files).toEqual([{ path: 'a', patch: '', before: 'old', after: 'new' }]);
    expect(nativeToolDetails({ tool: 'edit', state: { input: { filePath: 'stale' }, metadata: { filediff: { file: 'authoritative.txt', before: 'full old', after: 'full new', patch: '@@ file diff', additions: 1, deletions: 1 } } } }).files).toEqual([{ path: 'authoritative.txt', patch: '@@ file diff', before: 'full old', after: 'full new', additions: 1, deletions: 1 }]);
  });
  describe.each(['files', 'filediff'] as const)('%s metadata status through real historical Changes', branch => {
    const tool = (status: unknown, complete = true) => ({ name: branch === 'files' ? 'apply_patch' : 'write', state: { status: 'completed', input: { filePath: 'a.ts' }, metadata: branch === 'files'
      ? { files: [{ filePath: 'a.ts', status, ...(complete ? { before: '' } : {}), after: 'historical new text' }] }
      : { filediff: { file: 'a.ts', status, ...(complete ? { before: '' } : {}), after: 'historical new text' } } } });
    it.each(['added', 'modified', 'deleted', 'renamed'] as const)('retains validated %s without fetching or guessing from the empty before side', async status => {
      const files = nativeToolDetails(tool(status)).files;
      expect(files[0]).toMatchObject({ path: 'a.ts', status, before: '', after: 'historical new text' });
      expect(files[0].patch).toBe('');
      const calls: string[] = [], source: ChangesSource = { kind: 'turn', directory: '/fixture', sessionID: 'original', messageID: 'turn', files };
      const reader = createChangesReader(source, async path => { calls.push(path); throw new Error('Complete historical metadata must not fetch'); });
      await reader.select('a.ts');
      expect(reader.state().diffError).toBe(''); expect(reader.state().diff).toMatchObject({ path: 'a.ts', status, before: '', after: 'historical new text' });
      const isNew = nativeDiffIsNew(source, null, 'a.ts', reader.state().diff);
      expect(isNew).toBe(status === 'added'); expect(nativeDiffLayout('dynamic', 1600, isNew)).toBe(status === 'added' ? 'unified' : 'split');
      expect(calls).toEqual([]);
    });
    it.each([undefined, null, '', 'ADDED', 'completed', true, 1, {}])('omits invalid status %j rather than treating an empty before side as added', async status => {
      const files = nativeToolDetails(tool(status)).files; expect(files[0]).not.toHaveProperty('status');
      const source: ChangesSource = { kind: 'turn', directory: '/fixture', sessionID: 'original', messageID: 'turn', files };
      const reader = createChangesReader(source, async () => { throw new Error('Complete history must not fetch'); }); await reader.select('a.ts');
      expect(reader.state().diffError).toBe(''); expect(nativeDiffIsNew(source, null, 'a.ts', reader.state().diff)).toBe(false);
    });
    it('does not let added metadata turn one-sided history into body authority or fall back to current Git', async () => {
      const files = nativeToolDetails(tool('added', false)).files, calls: string[] = [];
      const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 'original', messageID: 'turn', files }, async path => { calls.push(path); return { diff: { file: 'a.ts', status: 'added', after: 'still only one side' } }; });
      await reader.select('a.ts');
      expect(reader.state().diff).toBeNull(); expect(reader.state().diffError).toBe('Historical diff body unavailable');
      expect(calls).toEqual(['/api/yuri/sessions/original/changes?directory=%2Ffixture&messageID=turn&file=a.ts']);
    });
  });
  it('projects todo rows instead of dumping the tool object', () => {
    expect(nativeToolDetails({ tool: 'todowrite', state: { input: { todos: [{ content: 'Verify', status: 'in_progress' }] } } }).todos).toEqual([{ content: 'Verify', status: 'in_progress' }]);
  });
  it('uses the Web artwork choices, native sizes and tool-specific description without changing navigation paths', () => {
    for (const [name, icon, size] of [['edit', 'pencil', 13], ['write', 'file-edit', 13], ['read', 'file-text', 14], ['shell', 'terminal-box', 14], ['grep', 'menu-search', 14], ['glob', 'file-search', 14], ['skill', 'book', 14], ['task', 'ai-agent', 14], ['webfetch', 'global', 14], ['lsp', 'scan-2', 14], ['unknown-plugin', 'tools', 14]] as const) expect(toolIconSpec(name)).toMatchObject({ name: icon, size });
    const edit = nativeToolDetails({ name: 'functions.patch', state: { metadata: { files: [{ filePath: '/fixture/a.ts', additions: 2, deletions: 1 }] } } });
    expect(edit.name).toBe('apply_patch');
    expect(nativeToolDescription(edit, '/fixture')).toBe('a.ts');
    expect(edit.files[0].path).toBe('/fixture/a.ts');
    expect(nativeToolDescription(nativeToolDetails({ name: 'shell', state: { title: 'Do not replace command', input: { command: 'first\nsecond' } } }), '/fixture')).toBe('first');
    expect(nativeToolDescription(nativeToolDetails({ name: 'shell', state: { input: { command: 'curl -sS \\\n  https://example.com' } } }), '/fixture')).toBe('curl -sS');
    expect(nativeToolDetails({ name: 'shell', state: { metadata: { exitCode: 75 }, output: '{"state":"running"}\n\nExit code: 75' } })).toMatchObject({ exitCode: 75, output: '{"state":"running"}\n\nExit code: 75' });
    expect(nativeToolDetails({ name: 'bash', metadata: { exit_code: '2' }, state: { status: 'completed', output: 'raw' } })).toMatchObject({ exitCode: 2, output: 'raw' });
    expect(nativeToolDetails({ name: 'read', state: { metadata: { exitCode: 1 } } }).exitCode).toBeNull();
    expect(nativeToolDescription(nativeToolDetails({ name: 'task', state: { input: { description: 'x'.repeat(120) } } }), '')).toHaveLength(80);
    expect(nativeToolDescription(nativeToolDetails({ name: 'read', state: { input: { filePath: '/fixtures/keep.ts' } } }), '/fixture')).toBe('/fixtures/keep.ts');
  });
  it('shows each multi-file patch basename with its own counts and keeps single-file totals on the row', () => {
    const patch = nativeToolDetails({ name: 'apply_patch', state: { metadata: { files: [
      { relativePath: 'packages/nsh/ios/main.swift', additions: 4, deletions: 0 },
      { filePath: 'packages/nsh/nsh.json', additions: '8', deletions: 0 },
      { relativePath: 'packages/nsh/ios/main.swift', additions: 1.9 },
    ] } } });
    expect(nativeMultiFileEntries(patch)).toEqual([
      { path: 'packages/nsh/ios/main.swift', name: 'main.swift', added: 5, removed: 0 },
      { path: 'packages/nsh/nsh.json', name: 'nsh.json', added: null, removed: 0 },
    ]);
    expect(nativeToolDescription(patch, '/workspace')).toBe('');
    expect(patch.files.map(file => file.path)).toEqual(['packages/nsh/ios/main.swift', 'packages/nsh/nsh.json', 'packages/nsh/ios/main.swift']);
    expect(nativeMultiFileEntries(nativeToolDetails({ name: 'apply_patch', state: { metadata: { files: [{ relativePath: 'packages/nsh/ios/main.swift', additions: 12 }] } } }))).toEqual([]);
    expect(nativeMultiFileEntries(nativeToolDetails({ name: 'edit', state: { metadata: { files: [{ filePath: 'a.ts', additions: 1 }, { filePath: 'b.ts', deletions: 2 }] } } }))).toEqual([]);
  });
  it('keeps grep/glob/list search paths out of file-change entries and formats search/lsp/web descriptions', () => {
    const grep = nativeToolDetails({ name: 'grep', state: { status: 'completed', input: { pattern: 'openChild', path: '/fixture/packages/nsh' }, output: 'Found 1 match\n/fixture/packages/nsh/a.ts:\n  Line 42: openChild()' } });
    expect(grep.path).toBe('');
    expect(grep.files).toEqual([]);
    expect(nativeToolDescription(grep, '/fixture')).toBe('openChild');

    const glob = nativeToolDetails({ name: 'glob', state: { status: 'completed', input: { pattern: '**/*.tsx', path: '/fixture' }, output: '/fixture/src/App.tsx\n/fixture/src/Main.tsx' } });
    expect(glob.path).toBe('');
    expect(glob.files).toEqual([]);
    expect(nativeToolDescription(glob, '/fixture')).toBe('**/*.tsx');

    const list = nativeToolDetails({ name: 'list', state: { status: 'completed', input: { path: '/fixture/packages/nsh' } } });
    expect(list.path).toBe('');
    expect(list.files).toEqual([]);
    expect(nativeToolDescription(list, '/fixture')).toBe('packages/nsh');

    const read = nativeToolDetails({ name: 'read', state: { status: 'completed', input: { filePath: '/fixture/src/a.ts', offset: 88 } } });
    expect(read.path).toBe('/fixture/src/a.ts');
    expect(read.line).toBe(88);
    expect(read.files).toEqual([]);

    const lsp = nativeToolDetails({ name: 'lsp', state: { status: 'completed', input: { operation: 'goToDefinition', filePath: '/fixture/src/a.ts', line: 12, character: 4 } } });
    expect(lsp.path).toBe('/fixture/src/a.ts');
    expect(lsp.line).toBe(12);
    expect(lsp.files).toEqual([]);
    expect(nativeToolDescription(lsp, '/fixture')).toBe('goToDefinition src/a.ts:12:4');

    const web = nativeToolDetails({ name: 'webfetch', state: { status: 'completed', input: { url: 'https://example.invalid/docs' } } });
    expect(web.files).toEqual([]);
    expect(nativeToolDescription(web, '/fixture')).toBe('https://example.invalid/docs');
  });
  it('parses structured grep and glob file matches without misclassifying prose output', () => {
    const grouped = nativeToolDetails({ name: 'grep', state: { status: 'completed', input: { pattern: 'openChild', path: '/fixture' }, output: 'Found 2 matches\n/fixture/packages/nsh/a.ts:\n  Line 42: openChild()\n  Line 99: return openChild()\n' } });
    expect(nativeSearchFileMatches(grouped, '/fixture')).toEqual([
      { key: '/fixture/packages/nsh/a.ts:42:2', path: '/fixture/packages/nsh/a.ts', displayPath: 'packages/nsh/a.ts', line: 42, preview: 'openChild()' },
      { key: '/fixture/packages/nsh/a.ts:99:3', path: '/fixture/packages/nsh/a.ts', displayPath: 'packages/nsh/a.ts', line: 99, preview: 'return openChild()' },
    ]);

    const rg = nativeToolDetails({ name: 'grep', state: { status: 'completed', input: { pattern: 'foo' }, output: 'src/a.ts:10:4: const foo = 1;' } });
    expect(nativeSearchFileMatches(rg, '/fixture')).toEqual([
      { key: '/fixture/src/a.ts:10:0', path: '/fixture/src/a.ts', displayPath: 'src/a.ts', line: 10, preview: 'const foo = 1;' },
    ]);

    const glob = nativeToolDetails({ name: 'glob', state: { status: 'completed', input: { pattern: '*.ts' }, output: '/fixture/a.ts\n/fixture/sub/b.ts\n' } });
    expect(nativeSearchFileMatches(glob, '/fixture')).toEqual([
      { key: '/fixture/a.ts:0', path: '/fixture/a.ts', displayPath: 'a.ts' },
      { key: '/fixture/sub/b.ts:1', path: '/fixture/sub/b.ts', displayPath: 'sub/b.ts' },
    ]);

    const literal = nativeToolDetails({ name: 'grep', state: { status: 'completed', input: { pattern: 'word', path: '/fixture' }, output: 'fixture literal **result**' } });
    expect(nativeSearchFileMatches(literal, '/fixture')).toEqual([]);
  });
  it('recognizes file-search and directory-list tools and projects grouped matches, list trees, and truncation', () => {
    expect(isFileSearchToolName('grep')).toBe(true);
    expect(isFileSearchToolName('glob')).toBe(true);
    expect(isFileSearchToolName('list')).toBe(true);
    expect(isFileSearchToolName('list_files')).toBe(true);
    expect(isFileSearchToolName('read')).toBe(false);
    expect(isFileSearchToolName('webfetch')).toBe(false);

    const grep = nativeToolDetails({
      name: 'grep',
      state: {
        status: 'completed',
        input: { pattern: 'animate-spin', path: '/fixture/packages/nsh', include: '*.tsx', caseSensitive: false },
        output: [
          'Found 3 matches',
          '/fixture/packages/nsh/settings-about.tsx:',
          '  Line 12: animate-spin',
          '  Line 245: reduceMotion() ? undefined : "animate-spin"',
          '/fixture/packages/nsh/chat-session-usage.tsx:',
          '  Line 45: showProgress() && "animate-spin"',
          '(Results are truncated. Consider using a more specific path or pattern.)',
        ].join('\n'),
      },
    });
    const projected = nativeSearchOutput(grep, '/fixture');
    expect(projected).toMatchObject({
      kind: 'content',
      pattern: 'animate-spin',
      scopePath: 'packages/nsh',
      include: '*.tsx',
      flags: ['ignore-case'],
      fileCount: 2,
      matchCount: 3,
      truncated: true,
    });
    expect(projected.groups.map(group => ({ fileName: group.fileName, dirPath: group.dirPath, count: group.matches.length }))).toEqual([
      { fileName: 'settings-about.tsx', dirPath: 'packages/nsh', count: 2 },
      { fileName: 'chat-session-usage.tsx', dirPath: 'packages/nsh', count: 1 },
    ]);

    const listTool = nativeToolDetails({
      name: 'list',
      state: {
        status: 'completed',
        input: { path: '/fixture/packages/nsh' },
        output: [
          '/fixture/packages/nsh/',
          '  ios/',
          '    App.swift',
          '  transcript-tools.tsx',
          '  README.md',
        ].join('\n'),
      },
    });
    const listProjected = nativeSearchOutput(listTool, '/fixture');
    expect(listProjected.kind).toBe('files');
    expect(listProjected.fileCount).toBe(3);
    expect(listProjected.groups.map(group => group.displayPath)).toEqual([
      'packages/nsh/ios/App.swift',
      'packages/nsh/transcript-tools.tsx',
      'packages/nsh/README.md',
    ]);
  });
  it('falls back to a non-empty tool name when a tool part arrives without a name', () => {
    expect(nativeToolDetails({ type: 'tool', id: 'call-1', name: '', state: { status: 'completed' } }).name).toBe('tool');
    expect(nativeToolDetails({ type: 'tool', id: 'call-2', state: { status: 'completed' } }).name).toBe('tool');
    expect(nativeToolDetails({ type: 'tool', id: 'call-3', name: '   ', state: { status: 'completed' } }).name).toBe('tool');
  });
});
