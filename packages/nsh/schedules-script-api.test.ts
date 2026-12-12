import { describe, expect, it } from 'vitest';
import { missingScriptToolLabels, readScriptCompletions, scriptCompletions } from './schedules-script-api';

const catalog = readScriptCompletions({ methods: [
  { name: 'yuri.plugins["a.team"]["read-item"]', signature: 'read-item(input)', description: 'Read one item.' },
  { name: 'yuri.sessions.list', signature: 'list(options?)', description: 'List sessions.' },
] });

function complete(source: string) {
  const word = /[\w$]*$/.exec(source)![0];
  return scriptCompletions(catalog, source, { offset: source.length, queryStart: source.length - word.length, position: { line: 0, column: source.length } });
}

describe('scheduled script completion', () => {
  it('uses namespace candidates, signatures and bracket-safe insertions', () => {
    expect(complete('return yuri.')).toEqual([{ label: 'plugins', kind: 'module' }, { label: 'sessions', kind: 'module' }]);
    expect(complete('await yuri.sessions.li')).toEqual([{ label: 'list', kind: 'method', detail: 'list(options?)', documentation: 'List sessions.' }]);
    expect(complete('yuri.plugins.')).toEqual([{ label: 'a.team', kind: 'module', insertText: '["a.team"]', range: { start: { line: 0, column: 12 }, end: { line: 0, column: 13 } } }]);
    expect(complete('yuri.plugins["a.team"].read')).toEqual([expect.objectContaining({ label: 'read-item', insertText: '["read-item"]', kind: 'method' })]);
  });

  it('does no catalog lookup outside the Yuri namespace and rejects malformed catalogs', () => {
    for (let i = 0; i < 50; i++) expect(complete(`${'x'.repeat(i)}; obj.sessions.foo`)).toEqual([]);
    expect(complete('obj.yuri.sessions.')).toEqual([]);
    expect(() => readScriptCompletions({})).toThrow('invalid_script_api');
  });

  it('formats only known, valid unavailable plugin dependencies', () => {
    expect(missingScriptToolLabels([{ kind: 'mcp', server: 'test' }, null, { kind: 'plugin', pluginId: 'a.team', tool: 'read-item' }])).toEqual(['yuri.plugins["a.team"]["read-item"]']);
  });
});
