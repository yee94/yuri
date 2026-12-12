import { describe, expect, it } from 'vitest';
import {
  buildPermissionPresentation,
  formatPermissionFieldLabel,
  getPermissionToolDisplayName,
  getPermissionToolIconName,
  getPermissionToolKind,
  isPermissionRequestNotFound,
  parsePermissionDiffLines,
  permissionFromRow,
  permissionScope,
  stripTrailingColon,
} from './permission-model';

describe('permission row normalization', () => {
  it('accepts v2 and legacy payloads and rejects incomplete rows', () => {
    expect(permissionFromRow({ id: '', sessionID: 'ses_1', action: 'bash' })).toBeNull();
    expect(permissionFromRow({ id: 'perm_1', sessionID: '', action: 'bash' })).toBeNull();

    expect(permissionFromRow({
      id: 'perm_v2',
      sessionID: 'ses_1',
      action: 'bash',
      resources: ['git status'],
      save: ['git *'],
      metadata: { command: 'git status' },
      source: { messageID: 'msg_1', id: 'call_1' },
    })).toEqual({
      id: 'perm_v2',
      sessionID: 'ses_1',
      permission: 'bash',
      patterns: ['git status'],
      always: ['git *'],
      metadata: { command: 'git status' },
    });

    expect(permissionFromRow({
      id: 'perm_legacy',
      sessionId: 'ses_2',
      permission: 'external_directory',
      patterns: ['/var/log/*'],
      always: ['/var/log/*'],
      metadata: { filepath: '/var/log' },
    })).toEqual({
      id: 'perm_legacy',
      sessionID: 'ses_2',
      permission: 'external_directory',
      patterns: ['/var/log/*'],
      always: ['/var/log/*'],
      metadata: { filepath: '/var/log' },
    });
  });

  it('derives stable scopes and tool classification', () => {
    expect(permissionScope({ sessionID: 'ses_1', id: 'perm_1' })).toBe('ses_1:perm_1');
    expect(getPermissionToolKind('shell_command')).toBe('bash');
    expect(getPermissionToolKind('str_replace_based_edit_tool')).toBe('edit');
    expect(getPermissionToolKind('file_write')).toBe('write');
    expect(getPermissionToolKind('curl')).toBe('webfetch');
    expect(getPermissionToolKind('external_directory')).toBe('generic');

    expect(getPermissionToolDisplayName('shell_command', 'Fallback')).toBe('bash');
    expect(getPermissionToolDisplayName('', 'Fallback')).toBe('Fallback');
    expect(getPermissionToolIconName('bash')).toBe('terminal-box');
    expect(getPermissionToolIconName('edit')).toBe('pencil-ai');
    expect(getPermissionToolIconName('write')).toBe('file-edit');
    expect(getPermissionToolIconName('webfetch')).toBe('global');
    expect(getPermissionToolIconName('generic')).toBe('tools');
  });
});

describe('permission presentation projection', () => {
  it('projects bash commands with summary, cwd, timeout, distinct always rules, and deduplicated patterns', () => {
    const req = permissionFromRow({
      id: 'p_bash',
      sessionID: 's1',
      action: 'bash',
      resources: ['bun run test'],
      save: ['bun run *'],
      metadata: {
        command: 'bun run test',
        description: 'Run unit test suite',
        cwd: '/workspace/app',
        timeout: 30000,
        always: ['should-be-filtered'],
      },
    })!;

    const view = buildPermissionPresentation(req, 'Permission');
    expect(view.toolKind).toBe('bash');
    expect(view.toolDisplayName).toBe('bash');
    expect(view.summary).toBe('Run unit test suite');
    expect(view.codeBlock).toEqual({ kind: 'command', text: 'bun run test' });
    expect(view.patterns).toEqual([]);
    expect(view.alwaysRules).toEqual(['bun run *']);
    expect(view.metaRows).toEqual([
      { key: 'cwd', labelKey: 'workingDirectory', value: '/workspace/app', mono: true },
      { key: 'timeout', labelKey: 'timeout', value: '30000ms', mono: true },
    ]);
  });

  it('projects edit diffs with semantic line kinds and replaceAll flag', () => {
    const req = permissionFromRow({
      id: 'p_edit',
      sessionID: 's1',
      action: 'edit',
      resources: ['packages/nsh/blocking.tsx'],
      save: ['packages/nsh/blocking.tsx'],
      metadata: {
        filePath: 'packages/nsh/blocking.tsx',
        replaceAll: true,
        diff: '@@ -1,2 +1,2 @@\n-old line\n+new line\n context',
      },
    })!;

    const view = buildPermissionPresentation(req, 'Permission');
    expect(view.toolKind).toBe('edit');
    expect(view.replaceAll).toBe(true);
    expect(view.patterns).toEqual([]);
    expect(view.alwaysRules).toEqual([]);
    expect(view.codeBlock).toEqual({
      kind: 'diff',
      header: 'packages/nsh/blocking.tsx',
      truncatedLines: 0,
      lines: [
        { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
        { kind: 'removed', text: '-old line' },
        { kind: 'added', text: '+new line' },
        { kind: 'context', text: ' context' },
      ],
    });
  });

  it('clips oversized diffs and distinguishes diff headers from added/removed lines', () => {
    const lines = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1 +1 @@',
      ...Array.from({ length: 200 }, (_, i) => `+line ${i}`),
    ].join('\n');
    const parsed = parsePermissionDiffLines(lines);
    expect(parsed.lines[0]).toEqual({ kind: 'meta', text: 'diff --git a/a.ts b/a.ts' });
    expect(parsed.lines[1]).toEqual({ kind: 'meta', text: '--- a/a.ts' });
    expect(parsed.lines[2]).toEqual({ kind: 'meta', text: '+++ b/a.ts' });
    expect(parsed.lines[3]).toEqual({ kind: 'hunk', text: '@@ -1 +1 @@' });
    expect(parsed.lines[4]).toEqual({ kind: 'added', text: '+line 0' });
    expect(parsed.lines).toHaveLength(180);
    expect(parsed.truncatedLines).toBe(24);
  });

  it('projects write content previews and webfetch requests cleanly', () => {
    const writeReq = permissionFromRow({
      id: 'p_write',
      sessionID: 's1',
      action: 'write',
      resources: ['src/new.ts'],
      metadata: { filePath: 'src/new.ts', content: 'export const x = 1;' },
    })!;
    const writeView = buildPermissionPresentation(writeReq, 'Permission');
    expect(writeView.codeBlock).toEqual({ kind: 'code', header: 'src/new.ts', text: 'export const x = 1;', truncatedLines: 0 });
    expect(writeView.patterns).toEqual([]);

    const fetchReq = permissionFromRow({
      id: 'p_fetch',
      sessionID: 's1',
      action: 'webfetch',
      resources: ['https://example.com/data'],
      metadata: {
        url: 'https://example.com/data',
        method: 'post',
        headers: { Accept: 'application/json' },
        body: { ok: true },
        timeout: 5000,
        format: 'json',
      },
    })!;
    const fetchView = buildPermissionPresentation(fetchReq, 'Permission');
    expect(fetchView.requestLine).toEqual({ method: 'POST', url: 'https://example.com/data' });
    expect(fetchView.patterns).toEqual([]);
    expect(fetchView.metaRows).toEqual([
      { key: 'headers', labelKey: 'headers', value: 'Accept: application/json', mono: true },
      { key: 'body', labelKey: 'body', value: '{\n  "ok": true\n}', mono: true },
      { key: 'timeout', labelKey: 'timeout', value: '5000ms', mono: true },
      { key: 'format', labelKey: 'responseFormat', value: 'json' },
    ]);
  });

  it('formats generic metadata labels cleanly and strips trailing colons', () => {
    const req = permissionFromRow({
      id: 'p_ext',
      sessionID: 's1',
      permission: 'external_directory',
      patterns: ['/tmp/logs/*'],
      always: ['/tmp/logs/*'],
      metadata: { filepath: '/tmp/logs', parentDir: '/tmp', always: ['/tmp/logs/*'] },
    })!;

    const view = buildPermissionPresentation(req, 'Permission');
    expect(view.patterns).toEqual(['/tmp/logs/*']);
    expect(view.alwaysRules).toEqual([]);
    expect(view.metaRows).toEqual([
      { key: 'filepath', label: 'File Path', value: '/tmp/logs', mono: true },
      { key: 'parentDir', label: 'Parent Directory', value: '/tmp', mono: true },
    ]);
    expect(formatPermissionFieldLabel('nested.file_path')).toBe('nested · File Path');
    expect(stripTrailingColon('Patterns:')).toBe('Patterns');
    expect(stripTrailingColon('模式：')).toBe('模式');
  });

  it('detects stale permission requests', () => {
    expect(isPermissionRequestNotFound({ status: 404 })).toBe(true);
    expect(isPermissionRequestNotFound(new Error('Permission request not found'))).toBe(true);
    expect(isPermissionRequestNotFound(new Error('network timeout'))).toBe(false);
  });
});
