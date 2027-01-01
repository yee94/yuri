import { describe, expect, it, vi } from 'vitest';
import {
  diagnoseJsoncObject,
  readOpencodeGlobalConfig,
  readOpencodeMcpRows,
  readYuriGlobalConfig,
  saveOpencodeGlobalConfig,
  saveYuriGlobalConfig,
  validateOpencodeGlobalJsonc,
  validateYuriGlobalJsonc,
} from './settings-opencode-core';

describe('settings-opencode-core (Yuri global config & MCP)', () => {
  it('locates errors in the original JSONC without leaking the source', () => {
    const result = diagnoseJsoncObject('{\r\n  /* note */ "key": "🔒"\r\n  "other": 2\r\n}');
    expect(result).toEqual({ line: 1, column: '  /* note */ "key": "🔒"'.length, issue: 'expected', expected: ',' });
    expect(diagnoseJsoncObject('{"key" 1}')).toMatchObject({ column: 7, expected: ':' });
    expect(diagnoseJsoncObject('{"key":"private\n}')).toMatchObject({ expected: '"' });
    expect(diagnoseJsoncObject('{"key":"\\q"}')).toMatchObject({ issue: 'escape', column: 8 });
    expect(diagnoseJsoncObject('{"key": [1,2}')).toMatchObject({ expected: ']' });
    expect(diagnoseJsoncObject('{"key":}')).toMatchObject({ issue: 'value' });
    expect(diagnoseJsoncObject('{/*')).toMatchObject({ expected: '*/', column: 1 });
    expect(diagnoseJsoncObject('{ // note\n key: 1}')).toMatchObject({ issue: 'key', line: 1, column: 1 });
    expect(diagnoseJsoncObject('{} {}')).toMatchObject({ issue: 'extra', column: 3 });
    expect(diagnoseJsoncObject('\uFEFF{ "plugins": ["-off", "demo",], }')).toBeNull();
  });
  it('validates JSON and JSONC objects while preserving URLs inside strings', () => {
    expect(validateYuriGlobalJsonc('{"provider":{"openai":{"apiKey":"https://example.invalid"}}}')).toBe(true);
    expect(
      validateOpencodeGlobalJsonc(`{
        // line comment
        "provider": { "demo": { "baseURL": "https://example.invalid/v1" } },
        /* block comment */
        "plugin": ["@eficy/opencode2-plugin",],
      }`),
    ).toBe(true);
    expect(validateYuriGlobalJsonc('[]')).toBe(false);
    expect(validateYuriGlobalJsonc('"string"')).toBe(false);
    expect(validateYuriGlobalJsonc('{ invalid }')).toBe(false);
    expect(validateYuriGlobalJsonc('{ /* unclosed')).toBe(false);
  });

  it('reads and saves Yuri global config through /api/config/global/yuri with yuri.jsonc fallback', async () => {
    const request = vi.fn().mockResolvedValueOnce({
      fileName: 'yuri.jsonc',
      content: '{\n  // Yuri global config\n  "model": "anthropic/claude-sonnet-4-5"\n}\n',
    });
    const doc = await readYuriGlobalConfig(request);
    expect(request).toHaveBeenCalledWith('/api/config/global/yuri');
    expect(doc).toEqual({
      fileName: 'yuri.jsonc',
      content: '{\n  // Yuri global config\n  "model": "anthropic/claude-sonnet-4-5"\n}\n',
    });

    const fallbackReq = vi.fn().mockResolvedValueOnce({});
    const fallbackDoc = await readOpencodeGlobalConfig(fallbackReq);
    expect(fallbackReq).toHaveBeenCalledWith('/api/config/global/yuri');
    expect(fallbackDoc.fileName).toBe('yuri.jsonc');
    expect(validateYuriGlobalJsonc(fallbackDoc.content)).toBe(true);
    expect(fallbackDoc.content).not.toContain('opencode.ai');

    const saveReq = vi.fn().mockResolvedValueOnce({ fileName: 'yuri.jsonc', content: '{"a":1}' });
    const saved = await saveYuriGlobalConfig(saveReq, '{"a":1}');
    expect(saveReq).toHaveBeenCalledWith('/api/config/global/yuri', 'PUT', { content: '{"a":1}' });
    expect(saved).toEqual({ fileName: 'yuri.jsonc', content: '{"a":1}' });

    const saveFallbackReq = vi.fn().mockResolvedValueOnce({});
    const savedFallback = await saveOpencodeGlobalConfig(saveFallbackReq, '{"b":2}');
    expect(saveFallbackReq).toHaveBeenCalledWith('/api/config/global/yuri', 'PUT', { content: '{"b":2}' });
    expect(savedFallback).toEqual({ fileName: 'yuri.jsonc', content: '{"b":2}' });

    const badReq = vi.fn();
    await expect(saveYuriGlobalConfig(badReq, '[1,2,3]')).rejects.toThrow('INVALID_JSONC');
    expect(badReq).not.toHaveBeenCalled();
  });

  it('merges configured and runtime MCP rows and degrades cleanly when runtime read fails', async () => {
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/api/config/mcp')) {
        return [{ name: 'context7', type: 'remote', enabled: true }];
      }
      if (path.startsWith('/api/mcp')) {
        return {
          data: [
            { name: 'context7', status: { status: 'connected' } },
            { name: 'magpie', type: 'local', status: 'connected' },
          ],
        };
      }
      throw new Error('unexpected');
    });
    const rows = await readOpencodeMcpRows(request);
    expect(rows).toEqual([
      { name: 'context7', type: 'remote', enabled: true, status: 'connected' },
      { name: 'magpie', type: 'local', enabled: true, status: 'connected' },
    ]);

    const degradedReq = vi.fn(async (path: string) => {
      if (path.startsWith('/api/config/mcp')) {
        return [{ name: 'context7', type: 'remote', enabled: true }];
      }
      throw new Error('offline');
    });
    const degraded = await readOpencodeMcpRows(degradedReq);
    expect(degraded).toEqual([{ name: 'context7', type: 'remote', enabled: true, status: '' }]);
  });
});
