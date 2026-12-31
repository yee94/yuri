import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as transcriptToolsModel from './transcript-tools-model';
import { resolveResourcePath, resourceParent, resourceWithin } from './resources-model';
import { isFileSearchToolName, isPathToolName, nativeMultiFileEntries, nativeSearchFileMatches, nativeSearchOutput, nativeToolDescription, nativeToolDescriptionIsPath, nativeToolDetails, nativeToolDuration } from './transcript-tools-model';
import { toolIconSpec } from '../ui/src/components/chat/message/parts/toolIconModel';
import { createChangesReader, type ChangesSource } from './chat-changes-model';
import { nativeDiffIsNew, nativeDiffLayout } from './chat-changes-layout';
import { hasUsableDiffBody, isCompleteTurnSource } from './desktop-diff-core';

it('marks Fleet tool results without mistaking ordinary shell text, self or roster queries for remote work', () => {
  const result = JSON.stringify({ hostId: 'swarm:dev-b', hostName: 'GPU "Studio"', stdout: 'x'.repeat(65536) });
  const command = `bun '/fixture/fleet.mjs' 'binding' 'host-exec'`;
  const shell = nativeToolDetails({ name: 'shell', state: { input: { command }, content: [{ type: 'text', text: result }] } });
  expect(shell.fleetTarget).toBe('GPU "Studio"');
  expect(nativeToolDescription(shell, '/repo')).not.toContain('binding');
  expect(nativeToolDetails({ name: 'bash', state: { input: { command: 'cat data' }, output: result } }).fleetTarget).toBeUndefined();
  expect(nativeToolDetails({ name: 'host_exec', state: { input: { host: 'self' }, output: '{"hostId":"self","hostName":"here"}' } }).fleetTarget).toBeUndefined();
  expect(nativeToolDetails({ name: 'fleet_list', state: { input: { host: 'swarm:dev-b' } } }).fleetTarget).toBeUndefined();
  expect(nativeToolDetails({ name: 'remote_delegate', state: { input: { host: 'swarm:dev-b' } } }).fleetTarget).toBe('dev-b');
  expect(nativeToolDetails({ name: 'functions.shell', state: { status: 'running', input: { command: `echo '{"host":"swarm:dev-b"}' | ${command}` } } }).fleetTarget).toBe('dev-b');
  expect(nativeToolDetails({ name: 'shell', state: { status: 'completed', input: { command: `echo '{"host":"self"}' | ${command}` }, output: '{"ok":true}' } }).fleetTarget).toBeUndefined();
  expect(nativeToolDetails({ name: 'remote_delegation_status', state: { output: `{"delegation":${result}}` } }).fleetTarget).toBe('GPU "Studio"');
  expect(nativeToolDetails({ name: 'shell', slim: true, state: { fleetTarget: 'GPU Studio' } }).fleetTarget).toBe('GPU Studio');
});

it('resolves read previews and desktop tabs against the host drive', () => {
  const project = 'D:\\project';
  for (const path of ['C:/Temp/图 1.png', 'C:\\Temp\\图 1.png']) {
    expect(resolveResourcePath(path, project)).toBe('C:/Temp/图 1.png');
    expect(transcriptToolsModel.nativeReadImagePath(path, project)).toBe('C:/Temp/图 1.png');
    expect(resourceParent(path)).toBe('C:/Temp');
  }
  expect(transcriptToolsModel.nativeReadImagePath('img\\a.png', project)).toBe('D:/project/img/a.png');
  expect(resourceParent('C:/a.png')).toBe('C:/');
  expect(resourceParent('C:/')).toBeNull();
  expect(resourceWithin('C:/a.png', 'D:/')).toBe(false);
  expect(resourceWithin('C:/a.png', '/')).toBe(false);
  for (const path of ['C:a.png', 'https://example.invalid/a.png', '//server/a.png']) {
    expect(transcriptToolsModel.nativeReadImagePath(path, project)).toBeUndefined();
  }
});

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
  it('treats completed newly created write/create tools as complete added diffs without historical hydration', async () => {
    const newBody = 'export const oauth = true;\nexport const scope = "read";\n';
    const cases = [
      {
        name: 'write',
        state: {
          status: 'completed',
          input: { path: '/external/worktree/oauth.ts', content: newBody },
          content: [{ type: 'text', text: 'Created file successfully: /external/worktree/oauth.ts' }],
          metadata: { truncated: false },
        },
      },
      {
        tool: 'write',
        state: {
          status: 'completed',
          input: { filePath: '/external/worktree/oauth.ts', content: newBody },
          output: 'Wrote file successfully.',
          metadata: { diagnostics: {}, filepath: '/external/worktree/oauth.ts', exists: false, truncated: false },
        },
      },
      {
        name: 'create',
        state: {
          status: 'completed',
          input: { filePath: '/external/worktree/oauth.ts', content: newBody },
        },
      },
    ];
    for (const part of cases) {
      const files = nativeToolDetails(part).files;
      expect(files).toEqual([
        {
          path: '/external/worktree/oauth.ts',
          patch: '',
          status: 'added',
          before: '',
          after: newBody,
          additions: 2,
          deletions: 0,
        },
      ]);
      expect(hasUsableDiffBody(files[0])).toBe(true);
      const source: ChangesSource = { kind: 'turn', directory: '/fixture', sessionID: 'original', messageID: 'turn', files };
      expect(isCompleteTurnSource(source)).toBe(true);
      const reader = createChangesReader(source, async () => { throw new Error('Newly created write tool must not hydrate'); });
      await reader.select('/external/worktree/oauth.ts');
      expect(reader.state().diffError).toBe('');
      expect(reader.state().diff).toMatchObject({ path: '/external/worktree/oauth.ts', status: 'added', before: '', after: newBody });
      expect(nativeDiffIsNew(source, null, '/external/worktree/oauth.ts', reader.state().diff)).toBe(true);
      expect(nativeDiffLayout('dynamic', 1600, true)).toBe('unified');
    }

    // Empty newly created files remain previewable added diffs.
    const emptyCreated = nativeToolDetails({
      name: 'write',
      state: {
        status: 'completed',
        input: { path: '/external/worktree/empty.ts', content: '' },
        content: [{ type: 'text', text: 'Created file successfully: /external/worktree/empty.ts' }],
        metadata: { truncated: false },
      },
    }).files;
    expect(emptyCreated).toEqual([{ path: '/external/worktree/empty.ts', patch: '', status: 'added', before: '', after: '', additions: 0, deletions: 0 }]);
    expect(hasUsableDiffBody(emptyCreated[0])).toBe(true);

    // Overwriting an existing file, or failed/running writes, must NOT fabricate before: '' and still hydrate.
    const completedOverwrites = [
      { name: 'write', state: { status: 'completed', input: { path: '/fixture/existing.ts', content: newBody }, content: [{ type: 'text', text: 'Wrote file successfully: existing.ts' }], metadata: { truncated: false } } },
      { tool: 'write', state: { status: 'completed', input: { filePath: '/fixture/existing.ts', content: newBody }, output: 'Wrote file successfully.', metadata: { exists: true } } },
    ];
    for (const part of completedOverwrites) {
      const files = nativeToolDetails(part).files;
      expect(files[0].before).toBeUndefined();
      expect(files[0].status).toBeUndefined();
      expect(files[0].writeFallback).toBe(true);
      expect(files[0].additions).toBe(2);
      expect(files[0].deletions).toBe(0);
      expect(hasUsableDiffBody(files[0])).toBe(false);

      // Hydrates first via workspace-relative path when the Host has a recorded diff.
      const hydrateCalls: string[] = [];
      const hydratedReader = createChangesReader(
        { kind: 'turn', directory: '/fixture', sessionID: 'original', messageID: 'turn', files },
        async path => { hydrateCalls.push(path); return { diff: { file: 'existing.ts', status: 'modified', before: 'old line\n', after: newBody } }; },
      );
      await hydratedReader.select('/fixture/existing.ts');
      expect(hydrateCalls).toEqual(['/api/yuri/sessions/original/changes?directory=%2Ffixture&messageID=turn&file=existing.ts']);
      expect(hydratedReader.state().diff).toMatchObject({ path: '/fixture/existing.ts', status: 'modified', before: 'old line\n', after: newBody });
      expect(hydratedReader.state().diffError).toBe('');

      // Falls back to written content when the Host recorded no diff (e.g. non-Git directory).
      const fallbackSource: ChangesSource = { kind: 'turn', directory: '/fixture', sessionID: 'original', messageID: 'turn', files };
      const fallbackReader = createChangesReader(fallbackSource, async path => {
        if (path.includes('/changes?')) throw Object.assign(new Error('HTTP 404: change_not_found'), { status: 404 });
        return { data: [] };
      });
      await fallbackReader.select('/fixture/existing.ts');
      expect(fallbackReader.state().diffError).toBe('');
      expect(fallbackReader.state().diffUnavailable).toBe(false);
      expect(fallbackReader.state().diff).toMatchObject({ path: '/fixture/existing.ts', status: 'added', before: '', after: newBody });
      expect(nativeDiffIsNew(fallbackSource, null, '/fixture/existing.ts', fallbackReader.state().diff)).toBe(true);
      expect(nativeDiffLayout('dynamic', 1600, nativeDiffIsNew(fallbackSource, null, '/fixture/existing.ts', fallbackReader.state().diff))).toBe('unified');

      // Transient Host outages stay retryable instead of silently falling back.
      const outageReader = createChangesReader(fallbackSource, async () => {
        throw Object.assign(new Error('HTTP 502: upstream'), { status: 502 });
      });
      await outageReader.select('/fixture/existing.ts');
      expect(outageReader.state()).toMatchObject({ diff: null, diffError: 'HTTP 502: upstream', diffUnavailable: false });
    }

    for (const nonCompleted of [
      { name: 'write', state: { status: 'error', input: { path: 'existing.ts', content: newBody }, metadata: { exists: false } } },
      { name: 'create', state: { status: 'running', input: { path: 'existing.ts', content: newBody } } },
    ]) {
      const files = nativeToolDetails(nonCompleted).files;
      expect(files[0].before).toBeUndefined();
      expect(files[0].status).toBeUndefined();
      expect(files[0].writeFallback).toBeUndefined();
      expect(hasUsableDiffBody(files[0])).toBe(false);
    }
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
  it('classifies path-bearing tool descriptions for middle truncation while keeping non-path tools tail-truncated', () => {
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'read', state: { input: { filePath: '/fixture/packages/gateway/src/domains/relay/session.ts' } } }))).toBe(true);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'edit', state: { input: { filePath: 'packages/gateway/src/domains/relay/router.ts' } } }))).toBe(true);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'write', state: { input: { filePath: 'packages/gateway/src/domains/ops/diagnostics.ts' } } }))).toBe(true);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'apply_patch', state: { metadata: { files: [{ filePath: 'packages/gateway/src/index.ts' }] } } }))).toBe(true);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'lsp', state: { input: { operation: 'goToDefinition', filePath: 'packages/gateway/src/index.ts', line: 12, character: 4 } } }))).toBe(true);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'lsp', state: { input: { operation: 'workspaceSymbol', query: 'Router', filePath: 'packages/gateway/src/index.ts' } } }))).toBe(false);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'list', state: { input: { path: '/fixture/packages/gateway/src' } } }))).toBe(true);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'list', state: { input: { path: '/fixture/packages/gateway/src', description: 'List gateway source' } } }))).toBe(false);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'bash', state: { input: { command: 'bun run --cwd packages/gateway type-check' } } }))).toBe(false);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'grep', state: { input: { pattern: 'foo', path: '/fixture/packages/gateway' } } }))).toBe(false);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'task', state: { input: { description: 'Inspect relay session handling' } } }))).toBe(false);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'question', state: { input: { questions: [{ question: 'Proceed?' }] } } }))).toBe(false);
    expect(nativeToolDescriptionIsPath(nativeToolDetails({ name: 'webfetch', state: { input: { url: 'https://example.invalid/docs' } } }))).toBe(false);

    expect(isPathToolName('read')).toBe(true);
    expect(isPathToolName('functions.edit:1')).toBe(true);
    expect(isPathToolName('patch')).toBe(true);
    expect(isPathToolName('list_files')).toBe(true);
    expect(isPathToolName('skill')).toBe(false);
    expect(isPathToolName('bash')).toBe(false);
    expect(isPathToolName('grep')).toBe(false);
  });
  it('renders NativeToolRow with middle ellipsis for file-path tools, multi-file entries, and task file summaries', () => {
    type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };
    const root = path.dirname(fileURLToPath(import.meta.url));
    const signal = <T,>(initial: T) => {
      let value = initial;
      const fn = (() => value) as (() => T) & { set: (next: T) => void };
      fn.set = (next: T) => { value = next; };
      return fn;
    };
    const lazyIfTransformer: ts.TransformerFactory<ts.SourceFile> = context => sourceFile => {
      const wrap = (expr: ts.Expression) => context.factory.createArrowFunction(undefined, undefined, [], undefined, undefined, expr);
      const visit: ts.Visitor = node => {
        if (ts.isJsxElement(node) && ts.isIdentifier(node.openingElement.tagName) && node.openingElement.tagName.text === 'If') {
          const opening = ts.visitNode(node.openingElement, visit) as ts.JsxOpeningElement;
          const closing = ts.visitNode(node.closingElement, visit) as ts.JsxClosingElement;
          const children = node.children.map(child => {
            const visited = ts.visitNode(child, visit) as ts.JsxChild;
            if (ts.isJsxElement(visited) || ts.isJsxSelfClosingElement(visited) || ts.isJsxFragment(visited)) {
              return context.factory.createJsxExpression(undefined, wrap(visited));
            }
            if (ts.isJsxExpression(visited) && visited.expression && !ts.isArrowFunction(visited.expression)) {
              return context.factory.createJsxExpression(undefined, wrap(visited.expression));
            }
            return visited;
          });
          return context.factory.updateJsxElement(node, opening, children, closing);
        }
        return ts.visitEachChild(node, visit, context);
      };
      return ts.visitNode(sourceFile, visit) as ts.SourceFile;
    };
    const js = ts.transpileModule(readFileSync(path.join(root, 'transcript-tools.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
      transformers: { before: [lazyIfTransformer] },
    }).outputText;
    const exports: Record<string, (props: Record<string, unknown>) => VNode> = {};
    const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({ type, props: props ?? {}, children });
    vm.runInNewContext(js, {
      exports, h, Fragment: 'Fragment', If: 'If', Each: 'Each', Object, Array, String, Number, Boolean, Math, Date, Map, Set, RegExp, Promise,
      require: (id: string) => {
        if (id === 'nsh') return { cleanup: () => {}, computed: (fn: () => unknown) => fn, createMotion: () => ({ opacity: signal(1), play: async () => {}, stop: () => {} }), effect: () => {}, lifecycle: () => 'active', platform: { os: 'android', desktop: false }, reduceMotion: () => false, safeArea: () => ({ top: 0, bottom: 0 }), Scroll: 'Scroll', signal, Text: 'Text', token: (k: string) => k, untracked: (fn: () => unknown) => fn(), View: 'View', windowSize: () => ({ width: 390, height: 844 }) };
        if (id === 'nsh/base') return { Button: 'Button', TextView: 'TextView' };
        if (id === './appearance-colors') return { token: (key: string) => key };
        if (id === './kit') return { createActive: (fn: () => boolean) => fn, createInterval: () => {}, createStore: <T extends Record<string, unknown>>(init: T) => [Object.fromEntries(Object.keys(init).map(k => [k, () => init[k]])), Object.assign(() => {}, { reset: () => {} })] };
        if (id === './chat-haptics') return { chatPressFeedback: () => {} };
        if (id === './i18n') return { t: (k: string) => k };
        if (id === './model') return { record: (v: unknown) => (v && typeof v === 'object' ? v : {}), text: (v: unknown) => (typeof v === 'string' ? v : '') };
        if (id === './state') return { app: { runtimeScope: () => null }, sessionWork: () => ({ identities: new Map() }) };
        if (id === './transcript-tools-model') return transcriptToolsModel;
        if (id === '../ui/src/components/chat/message/parts/toolIconModel') return { toolIconSpec: () => ({ name: 'file-text', size: 14 }) };
        if (id === '../ui/src/components/chat/message/parts/skillToolGrouping') return { getSkillNameFromToolPart: (p: { state?: { input?: { name?: string } } }) => p.state?.input?.name ?? null };
        if (id === '../ui/src/components/chat/message/parts/shellOutputModel') return { parseShellOutput: () => null };
        if (id === '../ui/src/lib/toolHelpers') return { formatToolInput: () => '', resolveToolDisplayName: (n: string) => n };
        if (id === '../ui/src/components/chat/todo/todoStatus') return { toTodoStatus: () => 'pending' };
        if (id === './chat-identity') return { NativeAgentAvatar: 'NativeAgentAvatar' };
        if (id === './chat-tasks') return { NativeTaskProgress: 'NativeTaskProgress', NativeTodoItemRow: 'NativeTodoItemRow' };
        if (id === './text-motion') return { NativeCharacterFadeText: 'NativeCharacterFadeText', NativeFadeInText: 'NativeFadeInText', NativeShimmerText: 'NativeShimmerText' };
        if (id === './glass-surface') return { androidMotionInFlight: () => false };
        if (id === './Icon') return { Icon: 'Icon' };
        if (id === './file-type-icon') return { NativeFileTypeIcon: 'NativeFileTypeIcon' };
        if (id === './appearance') return { nativeChatTextStyle: () => ({ fontSize: 13, lineHeight: 20 }), nativeToolPaletteTokens: () => undefined, nativeToolRailStyle: () => ({}) };
        if (id === './transcript-body-markdown') return { nativeSkillMarkdownOptions: {}, nativeTranscriptMarkdownStyles: () => ({}) };
        if (id === './attachment-card') return { NativeAttachmentCard: 'NativeAttachmentCard' };
        if (id === './native-image-preview') return { NativeImagePreview: 'NativeImagePreview' };
        if (id === './navigation-actions') return { navigationIconActionClass: () => '' };
        if (id === './native-sheet') return { NativeSheet: 'NativeSheet' };
        if (id === './desktop-theme') return { desktopGlassDividerColor: () => '#000', desktopGlassHoverFill: () => '#000' };
        if (id === './shell-output-inspector') return { NativeShellOutputInspector: 'NativeShellOutputInspector' };
        if (id === './search-output-inspector') return { NativeSearchOutputInspector: 'NativeSearchOutputInspector' };
        if (id === './runtime-scope') return { sameRuntimeScope: () => true };
        throw new Error(`Unexpected module ${id}`);
      },
    });

    const walk = (node: unknown, visit: (v: VNode) => void) => {
      if (!node) return;
      if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; }
      if (typeof node !== 'object') return;
      const v = node as VNode;
      visit(v);
      if (v.type === 'If') {
        const branch = v.props.when ? v.children : v.props.else;
        const nodes = Array.isArray(branch) ? branch : [branch];
        for (const item of nodes) walk(typeof item === 'function' ? (item as () => unknown)() : item, visit);
        return;
      }
      if (v.type === 'Each') {
        const items = Array.isArray(v.props.of) ? v.props.of : [];
        const renderItem = v.children[0];
        if (typeof renderItem === 'function') {
          for (let i = 0; i < items.length; i++) walk((renderItem as (item: () => unknown, index: () => number) => unknown)(() => items[i], () => i), visit);
        }
        return;
      }
      for (const child of v.children) walk(child, visit);
    };

    const renderRow = (tool: Record<string, unknown>, expanded = false) => {
      const disclosure = signal(expanded);
      const tree = exports.NativeToolRow({ tool, target: { kind: 'session', id: 's1', title: 's1', directory: '/fixture' }, current: () => true, disclosure });
      const fadeTexts: VNode[] = [];
      const texts: VNode[] = [];
      const all: VNode[] = [];
      walk(tree, v => {
        all.push(v);
        if (v.type === 'NativeFadeInText') fadeTexts.push(v);
        if (v.type === 'Text') texts.push(v);
      });
      return { fadeTexts, texts, all };
    };

    const readRow = renderRow({ id: 't1', name: 'read', state: { status: 'completed', input: { filePath: '/fixture/packages/gateway/src/domains/relay/session.ts' } } });
    expect(readRow.fadeTexts[0]?.props.class).toContain('min-w-0');
    expect((readRow.fadeTexts[0]?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis-middle');

    const editRow = renderRow({ id: 't2', name: 'edit', state: { status: 'completed', input: { filePath: 'packages/gateway/src/domains/relay/router.ts' } } });
    expect((editRow.fadeTexts[0]?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis-middle');

    const bashRow = renderRow({ id: 't3', name: 'bash', state: { status: 'completed', input: { command: 'bun run --cwd packages/gateway type-check' } } });
    expect((bashRow.fadeTexts[0]?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis');

    const skillRow = renderRow({ id: 't4', name: 'skill', state: { status: 'completed', input: { name: 'yuri-change-discipline', path: '/fixture/.agents/skills/yuri-change-discipline' } } });
    expect((skillRow.fadeTexts[0]?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis');

    const multiRow = renderRow({ id: 't5', name: 'apply_patch', state: { status: 'completed', metadata: { files: [{ filePath: 'packages/gateway/src/a-very-long-file.ts', additions: 1, deletions: 0 }, { filePath: 'packages/gateway/src/b-very-long-file.ts', additions: 2, deletions: 1 }] } } });
    const multiFileText = multiRow.texts.find(t => t.children.includes('a-very-long-file.ts'));
    expect((multiFileText?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis-middle');

    const taskRow = renderRow({ id: 't6', name: 'task', state: { status: 'completed', input: { description: 'Inspect files' }, metadata: { summary: [{ tool: 'read', state: { status: 'completed', title: 'packages/gateway/src/domains/relay/session.ts' } }, { tool: 'bash', state: { status: 'completed', title: 'bun run test' } }] } } }, true);
    const summaryReadText = taskRow.texts.find(t => t.children.includes('packages/gateway/src/domains/relay/session.ts'));
    const summaryBashText = taskRow.texts.find(t => t.children.includes('bun run test'));
    expect((summaryReadText?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis-middle');
    expect((summaryBashText?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis');

    const todoRow = renderRow({
      id: 't7',
      name: 'todowrite',
      state: {
        status: 'completed',
        input: {
          todos: [
            { content: 'Done item', status: 'completed' },
            { content: 'Active item', status: 'in_progress' },
            { content: 'Pending item', status: 'pending' },
          ],
        },
      },
    }, true);
    expect(todoRow.fadeTexts).toHaveLength(0);
    const todoCount = todoRow.texts.find(t => t.props.testID === 'tool-todo-count-t7');
    expect(todoCount?.children.join('')).toBe('1/3');
    const todoScroll = todoRow.all.find(n => n.props.testID === 'tool-todo-scroll-t7');
    expect(todoScroll?.props.contentClass).toContain('ml-2 pl-3 border-l');
    const todoItem0 = todoRow.all.find(n => n.props.testID === 'tool-todo-t7-0');
    expect(typeof todoItem0?.props.current).toBe('function');

    const execTool = {
      id: 't8',
      name: 'execute',
      time: { ran: 1000, completed: 4200 },
      state: {
        status: 'completed',
        title: 'Execute',
        input: { code: "return search({ namespace: 'wecom', limit: 20 });" },
        output: '{"items":[{"path":"tools.wecom.send"}]}',
      },
    };
    const execDetails = nativeToolDetails(execTool);
    expect(execDetails).toMatchObject({
      name: 'execute',
      code: "return search({ namespace: 'wecom', limit: 20 });",
      codeLanguage: 'javascript',
      exitCode: null,
    });
    expect(nativeToolDescription(execDetails, '/fixture')).toBe("return search({ namespace: 'wecom', limit: 20 });");
    expect(nativeToolDescriptionIsPath(execDetails)).toBe(false);
    expect(nativeToolDescription(nativeToolDetails({
      id: 't8-desc',
      name: 'execute',
      state: { status: 'completed', input: { description: 'Search WeCom tools', code: 'return 1;' } },
    }), '/fixture')).toBe('Search WeCom tools');

    const execRow = renderRow(execTool, true);
    expect((execRow.fadeTexts[0]?.props.style as Record<string, unknown>)?.textOverflow).toBe('ellipsis');
    expect(execRow.texts.find(t => t.props.testID === 'tool-duration-t8')?.children.join('')).toBe('3.2s');
    // Execute tool must open the NativeSheet inspector instead of expanding inline.
    expect(execRow.all.some(n => n.type === 'Scroll')).toBe(false);
    const execChevron = execRow.all.find(n => n.type === exports.NativeToolChevron);
    expect(execChevron?.props.expanded).toBe(false);

    // Completed write rows show +N (without /-0) matching the parent process group header.
    const renderDiffTexts = (row: ReturnType<typeof renderRow>) => {
      const diffNodes = row.all.filter(n => n.type === exports.NativeDiffCounts);
      const rendered: string[] = [];
      for (const node of diffNodes) {
        const sub = exports.NativeDiffCounts(node.props);
        walk(sub, v => {
          if (v.type === 'Text') rendered.push(v.children.join(''));
        });
      }
      return rendered;
    };

    const writeRow = renderRow({
      id: 't9-write',
      name: 'write',
      state: {
        status: 'completed',
        input: { filePath: 'packages/nsh/desktop-sidebar-mixing.ts', content: 'line\n'.repeat(302) },
      },
    });
    expect(renderDiffTexts(writeRow)).toEqual(['+302']);

    // Failed or active writes and non-edit tools with input.content must not display diff counts.
    const failedWriteRow = renderRow({
      id: 't10-write-err',
      name: 'write',
      state: { status: 'error', input: { filePath: 'packages/nsh/a.ts', content: 'line\n'.repeat(50) } },
    });
    expect(renderDiffTexts(failedWriteRow)).toEqual([]);

    const mcpRow = renderRow({
      id: 't11-mcp',
      name: 'mcp_iwiki_create',
      state: { status: 'completed', input: { content: 'doc\n'.repeat(40) } },
    });
    expect(renderDiffTexts(mcpRow)).toEqual([]);

    // Completed edit rows with metadata.diff or metadata.additions show +added/-removed.
    const slimEditRow = renderRow({
      id: 't12-edit-slim',
      name: 'edit',
      state: { status: 'completed', input: { filePath: 'a.ts' }, metadata: { additions: 5, deletions: 0 } },
    });
    expect(renderDiffTexts(slimEditRow)).toEqual(['+5', '/', '-0']);
  });
});
