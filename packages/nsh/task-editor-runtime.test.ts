import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
type Module = { imports: { path: string; original?: string; external?: boolean }[] };

test.each(['task-editor-prompt-core.ts', 'task-editor-native.fixture.tsx'])('%s bundles without Web aliases or unsupported runtime externals', entry => {
  const directory = mkdtempSync(path.join(tmpdir(), 'nsh-task-editor-dependencies-'));
  try {
    const metafile = path.join(directory, 'graph.json');
    const result = spawnSync('bun', ['build', `packages/nsh/${entry}`, '--target=browser', '--external=nsh', '--external=nsh/*', `--outdir=${directory}`, `--metafile=${metafile}`], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const graph = JSON.parse(readFileSync(metafile, 'utf8')) as { inputs: Record<string, Module>; outputs: Record<string, Module> };
    const aliases: string[] = [], unsupported: string[] = [];
    // Bun 1.3 can flag a relative import as external in metafile inputs even though the file is bundled.
    const bundled = (file: string, specifier: string) => specifier.startsWith('.')
      && ['', '.ts', '.tsx', '.js', '/index.ts', '/index.tsx'].some(suffix => path.posix.join(path.posix.dirname(file), specifier) + suffix in graph.inputs);
    for (const [file, module] of Object.entries({ ...graph.inputs, ...graph.outputs })) {
      for (const dependency of module.imports) {
        if (dependency.original?.startsWith('@/') || dependency.path.startsWith('@/')) aliases.push(`${file}: ${dependency.original ?? dependency.path}`);
        if (dependency.external && !/^nsh(?:\/|$)/.test(dependency.path) && !bundled(file, dependency.path)) unsupported.push(`${file}: ${dependency.path}`);
      }
    }
    for (const output of Object.keys(graph.outputs).filter(file => file.endsWith('.js'))) {
      const source = readFileSync(path.join(directory, output), 'utf8');
      for (const match of source.matchAll(/^import\s+(?:[^;]*?\bfrom\s*)?["']([^"']+)["']/gm)) {
        if (!/^nsh(?:\/|$)/.test(match[1]) && !/\.(?:svg|png|jpe?g|webp|gif)$/.test(match[1])) unsupported.push(`${output}: ${match[1]}`);
      }
    }
    expect(aliases, 'Native consumers cannot resolve Web @/ aliases').toEqual([]);
    expect(unsupported, 'Only NSH runtime modules may remain external').toEqual([]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
