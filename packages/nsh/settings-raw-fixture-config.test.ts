import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { prepareGitHubFixture } from './tests/settings-github-config.mjs';
import { prepareAboutFixture } from './tests/settings-about-fixture-config.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
for (const [kind, prepare] of [['github', prepareGitHubFixture], ['about', prepareAboutFixture]] as const) {
  it(`${kind}: generated engine config grants only strict synthetic ports and script remains syntactically executable`, () => {
    const directory = mkdtempSync(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'nsh-raw-config-'));
    try {
      const fixture = prepare(root, directory);
      const appDir = 'directory' in fixture ? fixture.directory : directory;
      const config = JSON.parse(readFileSync(path.join(appDir, 'nsh.json'), 'utf8'));
      expect(config.capabilities.host).toContain('connection.list'); expect(config.capabilities.host).toContain('runtime.request');
      expect(Object.keys(config.capabilities)).toEqual(['host']);
      for (const forbidden of ['connection.connect', 'connection.select', 'fetch', 'system.open']) expect(config.capabilities.host).not.toContain(forbidden);
      expect(fixture.host).toBe(path.join(directory, 'host.js'));
      const hostSource = ts.createSourceFile('host.js', readFileSync(fixture.host, 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.JS);
      expect(hostSource.statements.some(statement => ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) && !!statement.moduleSpecifier)).toBe(false);
      expect(hostSource.statements.some(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'createHost')).toBe(true);
      const entry = ts.createSourceFile(fixture.entry, readFileSync(path.join(appDir, fixture.entry), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
      const importer = entry.statements.find(ts.isImportDeclaration);
      expect(importer && ts.isStringLiteral(importer.moduleSpecifier)).toBe(true);
      if (!importer || !ts.isStringLiteral(importer.moduleSpecifier)) throw new Error('Missing fixture entry import');
      const imported = path.resolve(appDir, importer.moduleSpecifier.text);
      expect(path.basename(imported, '.tsx')).toBe(`settings-${kind}-fixture`);
      expect(readFileSync(path.extname(imported) ? imported : `${imported}.tsx`, 'utf8')).toBe(readFileSync(path.join(root, `settings-${kind}-fixture.tsx`), 'utf8'));
      const source = ts.createSourceFile('engine.ts', readFileSync(path.join(root, `settings-${kind}-engine.test.ts`), 'utf8'), ts.ScriptTarget.ES2023, true);
      let script = '';
      const visit = (node: ts.Node) => {
        if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'input' && ts.isCallExpression(node.initializer) && ts.isPropertyAccessExpression(node.initializer.expression) && ts.isArrayLiteralExpression(node.initializer.expression.expression)) {
          // Template steps interpolate host-side layout numbers; a numeric placeholder keeps the syntax check exact.
          script = node.initializer.expression.expression.elements.map(item => {
            if (ts.isStringLiteral(item) || ts.isNoSubstitutionTemplateLiteral(item)) return item.text;
            if (ts.isTemplateExpression(item)) return item.head.text + item.templateSpans.map(span => '0' + span.literal.text).join('');
            throw new Error('Unexpected engine script step');
          }).join('\n');
        }
        ts.forEachChild(node, visit);
      };
      visit(source); expect(script).toContain(`id:${kind}-fixture-ready`);
      expect(() => new vm.Script(`(async () => { ${script}\n })`)).not.toThrow();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}
