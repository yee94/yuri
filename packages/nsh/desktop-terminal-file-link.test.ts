import { describe, expect, it } from 'vitest';
import {
  computeTerminalTokenAnchor,
  extractTerminalPathCandidates,
} from './desktop-terminal-file-link';

describe('desktop-terminal-file-link', () => {
  it('extracts files from multi-column ls output including spaced filenames', () => {
    const line = 'README.md    My Notes.md    packages/nsh';
    const readme = extractTerminalPathCandidates(line, 2);
    expect(readme[0]).toMatchObject({
      raw: 'README.md',
      startCol: 0,
      endCol: 9,
    });

    const spaced = extractTerminalPathCandidates(line, 16);
    expect(spaced.map(c => c.raw)).toContain('My Notes.md');
    const spacedHit = spaced.find(c => c.raw === 'My Notes.md')!;
    expect(spacedHit.startCol).toBe(13);
    expect(spacedHit.endCol).toBe(24);
  });

  it('extracts filename and symlink target from ls -la output and ignores permissions', () => {
    const line = '-rw-r--r--  1 yee  staff  1234 Dec 14 16:30 My Report.pdf';
    expect(extractTerminalPathCandidates(line, 3)).toEqual([]);

    const fileHits = extractTerminalPathCandidates(line, 47);
    expect(fileHits[0]).toMatchObject({
      raw: 'My Report.pdf',
      startCol: 44,
      endCol: 57,
    });

    const linkLine = 'lrwxr-xr-x  1 yee  staff    12 Dec 14 16:30 current -> ./v2/app.ts';
    expect(extractTerminalPathCandidates(linkLine, 46)[0]?.raw).toBe('current');
    expect(extractTerminalPathCandidates(linkLine, 58)[0]?.raw).toBe('./v2/app.ts');
  });

  it('parses file:line:col, file(line,col), ls -F suffixes, git prefixes, and quoted paths', () => {
    const stackLine = '  at render (packages/nsh/desktop-chat.tsx:120:5)';
    const stackHits = extractTerminalPathCandidates(stackLine, 20);
    expect(stackHits[0]).toMatchObject({
      raw: 'packages/nsh/desktop-chat.tsx',
      line: 120,
      column: 5,
    });

    const tsError = 'src/app.ts(42,10): error TS2345';
    expect(extractTerminalPathCandidates(tsError, 5)[0]).toMatchObject({
      raw: 'src/app.ts',
      line: 42,
      column: 10,
    });

    const lsF = 'build.sh*   link@';
    expect(extractTerminalPathCandidates(lsF, 2).map(c => c.raw)).toContain('build.sh');

    const gitDiff = '+++ b/packages/nsh/App.tsx';
    expect(extractTerminalPathCandidates(gitDiff, 10).map(c => c.raw)).toContain('packages/nsh/App.tsx');

    const quoted = 'open "docs/设计 方案.md" now';
    const quotedHits = extractTerminalPathCandidates(quoted, 10);
    expect(quotedHits[0]).toMatchObject({
      raw: 'docs/设计 方案.md',
    });
  });

  it('accounts for wide CJK cell widths when mapping clicked columns and computing anchor bounds', () => {
    const line = '中文说明.md  index.ts';
    // 中文说明 = 4 chars * 2 cells = 8 cells, .md = 3 cells => total 11 cells (0..11), 2 spaces (11..13), index.ts (13..21)
    const cjkHit = extractTerminalPathCandidates(line, 4);
    expect(cjkHit[0]).toMatchObject({
      raw: '中文说明.md',
      startCol: 0,
      endCol: 11,
    });

    const asciiHit = extractTerminalPathCandidates(line, 15);
    expect(asciiHit[0]).toMatchObject({
      raw: 'index.ts',
      startCol: 13,
      endCol: 21,
    });

    const anchor = computeTerminalTokenAnchor(
      {
        pageX: 220,
        pageY: 505,
        positionX: 120,
        positionY: 5,
        cellWidth: 8,
        lineHeight: 20,
      },
      asciiHit[0]!,
    );
    expect(anchor).toEqual({
      origin: { x: 100 + 13 * 8, y: 500 },
      size: { width: 8 * 8, height: 20 },
    });
  });

  it('handles Windows drive paths, relative backslashes, and Windows line/col suffixes', () => {
    const winLine = 'Error at C:\\Users\\dev\\repo\\src\\app.ts:42:7 in build';
    const hit = extractTerminalPathCandidates(winLine, 16);
    expect(hit[0]).toMatchObject({
      raw: 'C:\\Users\\dev\\repo\\src\\app.ts',
      line: 42,
      column: 7,
    });

    const relWin = '.\\packages\\nsh\\App.tsx  README.md';
    expect(extractTerminalPathCandidates(relWin, 4)[0]?.raw).toBe('.\\packages\\nsh\\App.tsx');
  });

  it('ignores whitespace, URLs, dots, and pure numbers', () => {
    expect(extractTerminalPathCandidates('foo   bar', 4)).toEqual([]);
    expect(extractTerminalPathCandidates('https://example.com/a.ts', 10)).toEqual([]);
    expect(extractTerminalPathCandidates('.  ..  12345', 0)).toEqual([]);
    expect(extractTerminalPathCandidates('.  ..  12345', 3)).toEqual([]);
    expect(extractTerminalPathCandidates('.  ..  12345', 9)).toEqual([]);
  });
});
