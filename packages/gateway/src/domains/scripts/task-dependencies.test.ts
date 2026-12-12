import { describe, expect, it } from 'vitest';
import { missingScriptDependencies, scanScriptDependencies } from './task-dependencies.ts';

describe('script task dependencies', () => {
  it('finds static plugin and MCP calls once', () => {
    const source = `
      // yuri.plugins.example.comment()
      const text = "yuri.plugins.example.string()";
      await yuri.plugins.work.open({});
      await yuri.plugins['work.internal']["open-item"]({});
      await yuri.mcp.call('tasks', "get", {}, { project: 'test' });
      await yuri.mcp.call(dynamic, "get", {}, {});
      await yuri.plugins.work.open({});
    `;
    expect(scanScriptDependencies(source)).toEqual([
      { kind: 'plugin', pluginId: 'work', tool: 'open' },
      { kind: 'plugin', pluginId: 'work.internal', tool: 'open-item' },
      { kind: 'mcp', server: 'tasks', tool: 'get' },
    ]);
  });

  it('reports known missing capabilities and leaves unknown lookups to their caller', () => {
    const dependencies = scanScriptDependencies(`yuri.plugins.work.open({}); yuri.plugins.work.close({}); yuri.mcp.call('tasks', 'get', {}, {});`);
    expect(missingScriptDependencies(dependencies, (dependency) => {
      if (dependency.kind === 'mcp') return undefined;
      return dependency.tool === 'close';
    })).toEqual([{ kind: 'plugin', pluginId: 'work', tool: 'open' }]);
  });
});
