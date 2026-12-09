import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
type Module = { imports: { path: string; original?: string; external?: boolean }[] };
function graph(entry: string): Record<string, Module> {
  const directory = mkdtempSync(path.join(tmpdir(), 'nsh-picker-dependencies-'));
  try {
    const metafile = path.join(directory, 'graph.json');
    const result = spawnSync('bun', ['build', entry, '--target=browser', '--tree-shaking=false', '--external=nsh', '--external=nsh/*', `--outdir=${directory}`, `--metafile=${metafile}`], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(readFileSync(metafile, 'utf8')).inputs;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('picker helpers bundle only the native model adapter and import-free shared modules', () => {
  const modules = graph('packages/nsh/chat-models-helpers.ts');
  expect(Object.keys(modules).sort()).toEqual([
    'packages/nsh/chat-models-helpers.ts',
    'packages/nsh/model.ts',
    'packages/ui/src/lib/modelDisplay.ts',
    'packages/ui/src/lib/modelVariantOrder.ts',
    'packages/ui/src/lib/search/modelSearch.ts',
  ]);
  for (const [file, module] of Object.entries(modules)) {
    if (file !== 'packages/nsh/chat-models-helpers.ts') expect(module.imports).toEqual([]);
    for (const dependency of module.imports) expect(dependency.original).toMatch(/^\./);
  }
});

test('native GUI context dependencies resolve without aliases or browser transport/storage initialization', () => {
  const modules = graph('packages/nsh/gui-plugin-native-context-factory.ts');
  for (const [file, module] of Object.entries(modules)) {
    expect(file, `Browser runtime entered native GUI context: ${file}`).not.toMatch(/(?:node_modules\/|\/lib\/(?:desktop|runtime-switch|instanceScopedStorage|brand-storage-bootstrap)\.ts$|\/stores\/)/);
    for (const dependency of module.imports) {
      expect(dependency.original?.startsWith('@'), `Unresolved alias in ${file}: ${dependency.original}`).not.toBe(true);
      if (dependency.external) expect(dependency.path).toMatch(/^nsh(?:\/|$)/);
    }
  }
});

test.each(['chat-models-fixture.tsx', 'chat-composer-selection-fixture.tsx'])('production %s dependency closure contains no React, browser runtime, desktop, relay, or alias imports', entry => {
  const modules = graph(`packages/nsh/${entry}`);
  const allowedShared = /^packages\/ui\/src\/(?:assets\/|components\/(?:icon\/sprite\.ts$|chat\/(?:mobileControlsUtils\.ts$|todo\/todoStatus\.ts$))|contexts\/theme-validation\.ts$|sync\/(?:session-fork-boundary|transcript-order)\.ts$|lib\/(?:opencode\/goal\.ts$|followUpBehavior\.ts$|(?:modelBrand|providerBrand)\.ts$|modelDisplay\.ts$|search\/(?:modelSearch|fileMentionSearch|fuzzySearch)\.ts$|composer-autocomplete\/(?:rows|icons|mention-rank)\.ts$|agent(?:Colors|AvatarPalette)\.ts$|(?:typography|fontOptions)\.ts$|touch-gestures\/tap\.ts$|theme\/(?:baseTextColors\.ts$|themes\/)|i18n\/messages\/))/;
  const pureSearchDependency = /^node_modules\/\.bun\/(?:fuzzysort|fuse\.js)@[^/]+\/node_modules\/(?:fuzzysort|fuse\.js)\//;
  const purePathDependency = /^node_modules\/\.bun\/pathe@[^/]+\/node_modules\/pathe\/dist\/(?:index|shared\/pathe\.[\w-]+)\.mjs$/;
  const pureUtilityDependency = /^node_modules\/(?:\.bun\/radashi@[^/]+\/node_modules\/)?radashi\/dist\//;
  const pureModules = new Map<string, string[]>([
    ['packages/ui/src/components/chat/attachmentCitations.ts', ['../../composer/inline-attachment-sync', '../../composer/inline-visual']],
    ['packages/ui/src/components/chat/fileReferenceParser.ts', ['../../lib/path-utils']],
    ['packages/ui/src/components/chat/video.ts', []],
    ['packages/ui/src/components/chat/insertionBoundaries.ts', []],
    ['packages/ui/src/components/ui/heightSnapPhysics.ts', []],
    ['packages/ui/src/composer/inline-attachment-sync.ts', ['./inline-visual']],
    ['packages/ui/src/composer/inline-visual.ts', ['../sync/input-draft-types']],
    ['packages/ui/src/composer/session-mention-instruction.ts', []],
    ['packages/ui/src/composer/session-mention-display.ts', []],
    ['packages/ui/src/lib/draftStarters.ts', []],
    ['packages/ui/src/lib/dualLimitLru.ts', []],
    ['packages/ui/src/lib/gui-plugins/preferences.ts', ['../instanceScopedStorageKey']],
    ['packages/ui/src/lib/instanceScopedStorageKey.ts', []],
    ['packages/ui/src/lib/modelIdentifier.ts', []],
    ['packages/ui/src/lib/modelVariantOrder.ts', []],
    ['packages/ui/src/lib/path-utils.ts', []],
    ['packages/ui/src/lib/projectId.ts', []],
    ['packages/ui/src/lib/remote-projects/location.ts', ['../pathNormalization']],
    ['packages/ui/src/lib/session-retention-policy.ts', []],
    ['packages/ui/src/lib/slimActivityPart.ts', []],
    ['packages/ui/src/lib/systemReminder.ts', []],
    ['packages/ui/src/lib/unicodeMetrics.ts', []],
    ['packages/ui/src/lib/workspacePaths.ts', ['./pathNormalization', './systemReminder']],
    ['packages/ui/src/lib/worktrees/sessionWorktreeMetadata.ts', ['../pathNormalization', 'radashi']],
    ['packages/ui/src/mobile/mobileTabHeaderGeometry.ts', []],
    ['packages/ui/src/queries/assistantDTO.ts', []],
    ['packages/ui/src/queries/assistantContactMessages.ts', []],
    ['packages/ui/src/stores/composerQuotes.ts', []],
    ['packages/ui/src/sync/context-usage-projection.ts', ['./session-tool-content', './wire-guards', 'radashi']],
    ['packages/ui/src/sync/conversation-order.ts', []],
    ['packages/ui/src/sync/input-draft-types.ts', ['../lib/unicodeMetrics', '../lib/remote-projects/location']],
    ['packages/ui/src/sync/question-form.ts', []],
    ['packages/ui/src/sync/session-compaction.ts', []],
    ['packages/ui/src/sync/session-tool-content.ts', []],
    ['packages/ui/src/sync/streaming-haptic-events.ts', []],
    ['packages/ui/src/sync/wire-guards.ts', []],
  ]);
  for (const [file, module] of Object.entries(modules)) {
    expect(file.startsWith('packages/nsh/') || allowedShared.test(file) || pureModules.has(file) || pureSearchDependency.test(file) || file === 'packages/ui/src/lib/pathNormalization.ts' || purePathDependency.test(file) || pureUtilityDependency.test(file), `Non-native runtime dependency: ${file}`).toBe(true);
    if (file === 'packages/ui/src/lib/pathNormalization.ts') expect(module.imports.map(dependency => dependency.original ?? dependency.path)).toEqual(['pathe']);
    if (purePathDependency.test(file)) for (const dependency of module.imports) {
      expect(dependency.external).not.toBe(true);
      const depPath = path.isAbsolute(dependency.path) ? path.relative(root, dependency.path).replaceAll('\\', '/') : dependency.path;
      expect(purePathDependency.test(depPath), `Non-path runtime entered pathe: ${dependency.path}`).toBe(true);
    }
    const expectedImports = pureModules.get(file);
    if (expectedImports) expect([...new Set(module.imports.map(dependency => dependency.original ?? dependency.path))].sort()).toEqual([...expectedImports].sort());
    if (file === 'packages/ui/src/lib/opencode/goal.ts' || file === 'packages/ui/src/lib/followUpBehavior.ts' || file === 'packages/ui/src/components/chat/todo/todoStatus.ts') expect(module.imports).toEqual([]);
    for (const dependency of module.imports) {
      expect(dependency.original?.startsWith('@'), `Unresolved alias in ${file}: ${dependency.original}`).not.toBe(true);
      if (dependency.external) {
        // Bun can mark a relative edge to a module in another bundle chunk as external in its metafile.
        const resolved = dependency.path.startsWith('.') ? path.posix.resolve('/', path.posix.dirname(file), dependency.path).slice(1) : '';
        if ([resolved, `${resolved}.ts`, `${resolved}.tsx`].some(candidate => Object.hasOwn(modules, candidate))) continue;
        expect(dependency.path, `Unsupported external runtime in ${file}`).toMatch(/^nsh(?:\/|$)/);
      }
    }
  }
});
