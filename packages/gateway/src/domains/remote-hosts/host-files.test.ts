import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createYuriContactTools } from '../assistants/yuri-tools.ts';
import { runHostFile } from './host-files.ts';

describe('Fleet file operations', () => {
  const file = { host: 'self', cwd: '', path: 'dir/sample.txt' };
  beforeEach(() => { file.cwd = mkdtempSync(path.join(os.tmpdir(), 'host-files-')); });
  afterEach(() => rmSync(file.cwd, { recursive: true, force: true }));

  it('keeps BOM and line endings, validates all replacements before writing and pages raw text', async () => {
    const content = '\uFEFFfirst\r\ntwo\r\ntwo\r\n';
    await runHostFile('write', { ...file, content });
    for (const oldText of ['two', 'missing', 'first ', 'irs']) {
      await expect(runHostFile('edit', { ...file, edits: [{ oldText: 'first', newText: 'abc' }, { oldText, newText: '' }] })).rejects.toMatchObject({ code: 'host_file_failed' });
      expect(readFileSync(path.join(file.cwd, file.path), 'utf8')).toBe(content);
    }
    await runHostFile('edit', { ...file, edits: [{ oldText: 'first', newText: 'abc' }, { oldText: 'two\ntwo', newText: '二' }] });
    expect(readFileSync(path.join(file.cwd, file.path), 'utf8')).toBe('\uFEFFabc\r\n二\r\n');
    expect(await runHostFile('read', { ...file, limit: 1 })).toMatchObject({ nextOffset: 2, truncated: true });
    expect(await runHostFile('read', { ...file, offset: 2 })).toEqual({ text: '二\r\n', truncated: false });
  });

  it('distinguishes grep errors, empty matches, literal shell characters and output limits', async () => {
    const pattern = '$(touch injected)';
    await runHostFile('write', { ...file, content: pattern + '\n' + 'a'.repeat(55_000) });
    expect(await runHostFile('grep', { ...file, pattern, literal: true })).toMatchObject({ text: expect.stringContaining(pattern) });
    expect(existsSync(path.join(file.cwd, 'injected'))).toBe(false);
    expect(await runHostFile('grep', { ...file, pattern: 'absent' })).toEqual({ text: '', truncated: false });
    expect(await runHostFile('grep', { ...file, pattern: '^a' })).toMatchObject({ truncated: true });
    await expect(runHostFile('grep', { ...file, pattern: '[' })).rejects.toMatchObject({ code: 'grep_failed' });
    await expect(runHostFile('read', { ...file, offset: 0 })).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('binds Assistant file tools to their caller and rejects forged arguments', async () => {
    const fileOnHost = vi.fn(async () => ({ text: 'test' }));
    const tools = createYuriContactTools({ fleet: { listFleet: vi.fn(), fileOnHost }, assistantID: 'a1' });
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['host_read', 'host_write', 'host_edit', 'host_grep', 'host_exec']));
    const read = tools.find(t => t.name === 'host_read')!;
    expect(await read.execute('id', { ...file, parentId: 'other' })).toMatchObject({ isError: true });
    expect(fileOnHost).not.toHaveBeenCalled();
    expect(await read.execute('id', file)).toMatchObject({ details: { text: 'test' } });
    expect(fileOnHost).toHaveBeenCalledWith('read', file, expect.objectContaining({ parentKind: 'assistant', parentId: 'a1' }), undefined);
  });
});
