import { describe, expect, it, vi } from 'vitest';
import {
  readOpencodeGlobalConfig,
  readOpencodeMcpRows,
  saveOpencodeGlobalConfig,
  validateOpencodeGlobalJsonc,
} from './settings-opencode-core';

describe('settings-opencode-core', () => {
  it('validates JSON and JSONC objects while preserving URLs inside strings', () => {
    expect(validateOpencodeGlobalJsonc('{"$schema":"https://opencode.ai/config.json"}')).toBe(true);
    expect(
      validateOpencodeGlobalJsonc(`{
        // line comment
        "$schema": "https://opencode.ai/config.json",
        /* block comment */
        "plugin": ["@eficy/opencode2-plugin",],
      }`),
    ).toBe(true);
    expect(validateOpencodeGlobalJsonc('[]')).toBe(false);
    expect(validateOpencodeGlobalJsonc('"string"')).toBe(false);
    expect(validateOpencodeGlobalJsonc('{ invalid }')).toBe(false);
    expect(validateOpencodeGlobalJsonc('{ /* unclosed')).toBe(false);
  });

  it('reads and saves global opencode config through /api/config/global/opencode', async () => {
    const request = vi.fn().mockResolvedValueOnce({
      fileName: 'opencode.jsonc',
      content: '{\n  "model": "anthropic/claude-sonnet-4-5"\n}\n',
    });
    const doc = await readOpencodeGlobalConfig(request);
    expect(request).toHaveBeenCalledWith('/api/config/global/opencode');
    expect(doc).toEqual({
      fileName: 'opencode.jsonc',
      content: '{\n  "model": "anthropic/claude-sonnet-4-5"\n}\n',
    });

    const saveReq = vi.fn().mockResolvedValueOnce({ fileName: 'opencode.jsonc', content: '{"a":1}' });
    const saved = await saveOpencodeGlobalConfig(saveReq, '{"a":1}');
    expect(saveReq).toHaveBeenCalledWith('/api/config/global/opencode', 'PUT', { content: '{"a":1}' });
    expect(saved.content).toBe('{"a":1}');

    const badReq = vi.fn();
    await expect(saveOpencodeGlobalConfig(badReq, '[1,2,3]')).rejects.toThrow('INVALID_JSONC');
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
